/**
 * MINO as a desktop app: one window, one tray icon, and the brain behind it.
 *
 * The browser shortcut needed three things lined up by hand — the bridge, the
 * dev server and a Chrome window — and failed silently whenever one was
 * missing. This shell owns all of it:
 *
 *   - starts the bridge (the brain) if nothing is answering on 8787, with the
 *     keys from .env.local and writes enabled, and restarts it if it dies;
 *   - rebuilds the interface when the source is newer than dist/, then serves
 *     it on 127.0.0.1:5174, a port the bridge already trusts;
 *   - keeps listening while hidden: closing the window sends MINO to the tray
 *     rather than quitting, and background throttling is off so the wake word
 *     still works when the window is not in front;
 *   - grants the microphone and camera without a prompt (this is MINO's own
 *     window, not a website), and lets speech play without a click first;
 *   - Ctrl+Alt+M shows or hides MINO from anywhere, and Ctrl+Alt+Space brings
 *     MINO forward and starts listening without the wake word.
 *
 * The passcode screen stays. Set MINO_PASSCODE in .env.local to change it.
 */

const {
  app, BrowserWindow, Tray, Menu, globalShortcut, ipcMain, nativeImage, session, shell, Notification,
} = require('electron')
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const { spawn, spawnSync } = require('node:child_process')
const os = require('node:os')

const root = path.resolve(__dirname, '..')
const dist = path.join(root, 'dist')
const logDir = path.join(root, '.mino')
const bridgeLog = path.join(logDir, 'desktop-bridge.log')
const BRIDGE_PORT = Number(process.env.JARVIS_BRIDGE_PORT) || 8787
const HOTKEY_TOGGLE = 'CommandOrControl+Alt+M'
const HOTKEY_TALK = 'CommandOrControl+Alt+Space'
const HOTKEY_GLOBE = 'CommandOrControl+Alt+G'
const apps = require('./apps.cjs')

app.setName('MINO')
if (process.platform === 'win32') app.setAppUserModelId('com.mino.desktop')
// Speech must be able to start before anyone clicks in the window: an answer
// that arrives while MINO is in the tray would otherwise play nothing.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')
// Keep the audio and timers running at full rate when the window is covered.
app.commandLine.appendSwitch('disable-background-timer-throttling')
app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')

// Two MINOs hear the same wake word and answer over each other.
if (!app.requestSingleInstanceLock()) {
  app.quit()
  return
}

/** .env.local, parsed the way run-mino-bridge.ps1 reads it. Values never logged. */
function readEnvFile() {
  const vars = {}
  try {
    for (const line of fs.readFileSync(path.join(root, '.env.local'), 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/)
      if (!m) continue
      let v = m[2]
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
      vars[m[1]] = v
    }
  } catch { /* no .env.local: MINO still runs, on the browser's own voice */ }
  return vars
}

const envFile = readEnvFile()
const passcode = process.env.MINO_PASSCODE || envFile.MINO_PASSCODE || '5002'

let mainWindow = null
let tray = null
let quitting = false
let unlocked = false
let faceUrl = null
let status = { brain: 'starting', face: 'starting' }

// -- window state ------------------------------------------------------------

const stateFile = () => path.join(app.getPath('userData'), 'window.json')
function loadBounds() {
  try { return JSON.parse(fs.readFileSync(stateFile(), 'utf8')) } catch { return {} }
}
function saveBounds() {
  if (!mainWindow || mainWindow.isDestroyed()) return
  try {
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true })
    fs.writeFileSync(stateFile(), JSON.stringify({ ...mainWindow.getNormalBounds(), maximized: mainWindow.isMaximized() }))
  } catch { /* cosmetic only */ }
}

// -- status ------------------------------------------------------------------

function setStatus(part, value) {
  status = { ...status, [part]: value }
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('mino:status', status)
  refreshTray()
}

function probe(url, timeout = 1500) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout }, (res) => {
      let body = ''
      res.on('data', (d) => { body += d })
      res.on('end', () => resolve(res.statusCode === 200 ? body : null))
    })
    req.on('timeout', () => req.destroy())
    req.on('error', () => resolve(null))
  })
}

async function waitFor(url, seconds) {
  const until = Date.now() + seconds * 1000
  while (Date.now() < until) {
    if (await probe(url)) return true
    await new Promise((r) => setTimeout(r, 500))
  }
  return false
}

// -- the brain ---------------------------------------------------------------

/**
 * A real node.exe, not Electron's. The bridge spawns the `claude` CLI and MCP
 * servers that expect `node` and `npx` on PATH, so the Node install has to be
 * on PATH for the child anyway — a desktop shortcut does not always inherit it.
 */
function nodeSetup() {
  const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH'
  const extra = [
    'C:\\Program Files\\nodejs',
    process.env.APPDATA && path.join(process.env.APPDATA, 'npm'),
    process.env.USERPROFILE && path.join(process.env.USERPROFILE, '.local', 'bin'),
  ].filter((p) => p && fs.existsSync(p))
  const fullPath = [...extra, process.env[pathKey] || ''].join(path.delimiter)
  const exe = process.platform === 'win32' ? 'node.exe' : 'node'
  const node = fullPath.split(path.delimiter).map((d) => path.join(d, exe)).find((p) => fs.existsSync(p))
  return { node, pathKey, fullPath }
}

let bridge = null
let bridgeOwned = false
let restarts = 0

async function startBridge() {
  if (await probe(`http://127.0.0.1:${BRIDGE_PORT}/health`)) {
    bridgeOwned = false
    setStatus('brain', 'online')
    return
  }
  const { node, pathKey, fullPath } = nodeSetup()
  const env = {
    ...process.env,
    ...envFile,
    [pathKey]: fullPath,
    JARVIS_ALLOW_WRITES: '1',
    JARVIS_ALLOW_LAN: '1',
    JARVIS_ALLOWED_ORIGINS: [envFile.JARVIS_ALLOWED_ORIGINS, 'https://tony-jarvis-sigma.vercel.app'].filter(Boolean).join(','),
  }
  if (!node) env.ELECTRON_RUN_AS_NODE = '1'
  fs.mkdirSync(logDir, { recursive: true })
  const log = fs.openSync(bridgeLog, 'a')
  fs.writeSync(log, `\n--- ${new Date().toISOString()} desktop starting the bridge ---\n`)
  setStatus('brain', 'starting')
  bridgeOwned = true
  const startedAt = Date.now()
  bridge = spawn(node || process.execPath, ['bridge/server.mjs'], {
    cwd: root, env, windowsHide: true, stdio: ['ignore', log, log],
  })
  fs.closeSync(log)
  bridge.on('exit', (code) => {
    bridge = null
    if (quitting) return
    // A bridge that ran for a minute crashed; one that died at once is broken,
    // and hammering it every second helps nobody.
    if (Date.now() - startedAt > 60_000) restarts = 0
    restarts++
    const delay = Math.min(30_000, 2000 * 2 ** (restarts - 1))
    setStatus('brain', `offline (exit ${code}) — retrying in ${Math.round(delay / 1000)}s`)
    if (restarts === 3) notify('MINO lost the brain', `The bridge keeps stopping. See ${bridgeLog}`)
    setTimeout(() => { if (!quitting) startBridge() }, delay)
  })
  const ok = await waitFor(`http://127.0.0.1:${BRIDGE_PORT}/health`, 90)
  if (bridge) setStatus('brain', ok ? 'online' : 'not answering — see log')
}

function stopBridge() {
  if (!bridge || !bridgeOwned) return
  // A deliberate stop is not a crash; do not schedule a restart for it.
  bridge.removeAllListeners('exit')
  // The bridge has its own children (claude, MCP servers); take the tree down.
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(bridge.pid), '/T', '/F'], { windowsHide: true })
  else bridge.kill('SIGTERM')
  bridge = null
}

async function restartBridge() {
  if (!bridgeOwned && !bridge) {
    notify('MINO', 'The brain was started outside this app. Restart it where it was started.')
    return
  }
  restarts = 0
  stopBridge()
  await new Promise((r) => setTimeout(r, 800))
  await startBridge()
}

// -- the face ----------------------------------------------------------------

function newestMtime(dir) {
  let newest = 0
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return 0 }
  for (const e of entries) {
    const p = path.join(dir, e.name)
    newest = Math.max(newest, e.isDirectory() ? newestMtime(p) : fs.statSync(p).mtimeMs)
  }
  return newest
}

function interfaceIsStale() {
  const built = path.join(dist, 'index.html')
  if (!fs.existsSync(built)) return true
  const builtAt = fs.statSync(built).mtimeMs
  const sources = [newestMtime(path.join(root, 'src')), ...['index.html', 'vite.config.ts', '.env.local'].map((f) => {
    try { return fs.statSync(path.join(root, f)).mtimeMs } catch { return 0 }
  })]
  return Math.max(...sources) > builtAt
}

function buildInterface(force = false) {
  if (!force && !interfaceIsStale()) return Promise.resolve(true)
  setStatus('face', 'building the interface…')
  const { node, pathKey, fullPath } = nodeSetup()
  return new Promise((resolve) => {
    const child = spawn(node || process.execPath, ['node_modules/vite/bin/vite.js', 'build'], {
      cwd: root,
      windowsHide: true,
      env: { ...process.env, [pathKey]: fullPath, ...(node ? {} : { ELECTRON_RUN_AS_NODE: '1' }) },
      stdio: 'ignore',
    })
    child.on('exit', (code) => resolve(code === 0))
    child.on('error', () => resolve(false))
  })
}

const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.wasm': 'application/wasm',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav', '.woff2': 'font/woff2', '.onnx': 'application/octet-stream', '.task': 'application/octet-stream',
}

/** Extra roots: the wallpaper page, and three.js for it, straight from node_modules. */
const MOUNTS = {
  '/wallpaper/': path.join(__dirname, 'wallpaper'),
  '/vendor/': path.join(root, 'node_modules', 'three', 'build'),
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  const pathname = decodeURIComponent(url.pathname)
  const mount = Object.keys(MOUNTS).find((m) => pathname.startsWith(m))
  const base = mount ? MOUNTS[mount] : dist
  const wanted = mount ? pathname.slice(mount.length) || 'index.html' : pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
  const file = path.resolve(base, wanted)
  if (file !== base && !file.startsWith(base + path.sep)) return res.writeHead(403).end('Forbidden')
  fs.readFile(file, (err, data) => {
    if (err && mount) return res.writeHead(404).end('Not found')
    if (err) {
      return fs.readFile(path.join(dist, 'index.html'), (fallbackErr, index) =>
        fallbackErr ? res.writeHead(404).end('Not found') : res.writeHead(200, { 'Content-Type': types['.html'] }).end(index))
    }
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' })
    res.end(data)
  })
})

/** 5174 first; anything in 5174–5199 is a port the bridge accepts. */
function listen(port = 5174) {
  return new Promise((resolve, reject) => {
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE' && port < 5199) resolve(listen(port + 1))
      else reject(err)
    })
    server.listen(port, '127.0.0.1', () => resolve(port))
  })
}

async function startFace() {
  const built = await buildInterface()
  if (!fs.existsSync(path.join(dist, 'index.html'))) {
    setStatus('face', 'interface build failed — run npm run build')
    return
  }
  const port = await listen()
  faceUrl = `http://127.0.0.1:${port}`
  startPhoneFace(port).catch(() => {})
  setStatus('face', built ? 'ready' : 'ready (using the previous build)')
}

/**
 * MINO's face for the phone, over TLS on 5443 (phones only grant the
 * microphone to a secure page). It forwards pages to the face server above and
 * the socket to the brain. This is what a voice call from MINO opens.
 */
let phoneFace = null
async function startPhoneFace(port) {
  const busy = await new Promise((resolve) => {
    const s = require('node:net').connect(5443, '127.0.0.1')
    s.once('connect', () => { s.destroy(); resolve(true) })
    s.once('error', () => resolve(false))
  })
  if (busy) return
  const { node, pathKey, fullPath } = nodeSetup()
  const log = fs.openSync(path.join(logDir, 'phone-face.log'), 'a')
  phoneFace = spawn(node || process.execPath, ['bridge/face-tls.mjs'], {
    cwd: root,
    windowsHide: true,
    stdio: ['ignore', log, log],
    env: { ...process.env, [pathKey]: fullPath, MINO_FACE_PORT: String(port), ...(node ? {} : { ELECTRON_RUN_AS_NODE: '1' }) },
  })
  fs.closeSync(log)
  phoneFace.on('exit', () => { phoneFace = null })
}

async function rebuildAndReload() {
  const ok = await buildInterface(true)
  setStatus('face', ok ? 'ready' : 'rebuild failed — showing the previous build')
  if (unlocked && mainWindow) mainWindow.loadURL(faceUrl)
}

// -- the window --------------------------------------------------------------

function iconPath(name) {
  return path.join(__dirname, name)
}

/**
 * Saved bounds, pulled back inside the screen. A window remembered mostly
 * below the bottom edge (it happened: y 834 on a 1080 screen) reopened as a
 * bare title bar with the interface out of reach.
 */
function onScreen(saved) {
  const { screen } = require('electron')
  const area = screen.getDisplayMatching({ x: saved.x ?? 0, y: saved.y ?? 0, width: saved.width || 1280, height: saved.height || 820 }).workArea
  const width = Math.min(saved.width || 1280, area.width)
  const height = Math.min(saved.height || 820, area.height)
  const x = Math.min(Math.max(saved.x ?? area.x + (area.width - width) / 2, area.x), area.x + area.width - width)
  const y = Math.min(Math.max(saved.y ?? area.y + (area.height - height) / 2, area.y), area.y + area.height - height)
  return { x: Math.round(x), y: Math.round(y), width, height }
}

function createWindow() {
  const saved = loadBounds()
  mainWindow = new BrowserWindow({
    ...onScreen(saved),
    // Full screen unless the user has chosen a window with F11.
    fullscreen: settings.fullscreen !== false,
    minWidth: 900,
    minHeight: 620,
    title: 'M.I.N.O.',
    icon: iconPath('icon.png'),
    autoHideMenuBar: true,
    backgroundColor: '#01060c',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  })
  if (saved.maximized) mainWindow.maximize()
  mainWindow.once('ready-to-show', () => mainWindow.show())
  mainWindow.loadFile(path.join(__dirname, 'lock.html'))
  mainWindow.webContents.on('did-finish-load', () => mainWindow.webContents.send('mino:status', status))

  // Links the assistant shows open in the real browser, not inside MINO.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (url.startsWith('file:') || (faceUrl && url.startsWith(faceUrl))) return
    e.preventDefault()
    if (/^https?:/i.test(url)) shell.openExternal(url)
  })
  // F5 reloads, F12 opens the console — the two things you reach for when the
  // voice loop misbehaves.
  mainWindow.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return
    if (input.key === 'F5') { e.preventDefault(); mainWindow.webContents.reload() }
    if (input.key === 'F12') { e.preventDefault(); mainWindow.webContents.toggleDevTools() }
    if (input.key === 'F11') {
      e.preventDefault()
      const full = !mainWindow.isFullScreen()
      mainWindow.setFullScreen(full)
      saveSettings({ fullscreen: full })
    }
  })

  let hinted = false
  mainWindow.on('close', (e) => {
    saveBounds()
    if (quitting) return
    // Closing minimizes; MINO stays on the taskbar/dock and keeps listening.
    e.preventDefault()
    tuck()
    if (!hinted && tray && process.platform === 'win32') {
      hinted = true
      tray.displayBalloon({
        iconType: 'info',
        title: 'MINO is still listening',
        content: 'Click MINO on the taskbar, or press Ctrl+Alt+M, to bring it back. Exit with the EXIT button or Ctrl+Alt+Q.',
      })
    }
  })
  // Brought back from the taskbar: back to full screen if that is where it was.
  mainWindow.on('restore', () => {
    if (tucking) return
    if (wasFullScreen) { mainWindow.setFullScreen(true); wasFullScreen = false }
  })
  mainWindow.on('resize', saveBounds)
  mainWindow.on('move', saveBounds)
}

/**
 * Out of the way without leaving the taskbar: minimized, not hidden, so MINO
 * keeps its taskbar/dock button. A full-screen window will not minimize, so it
 * steps out of full screen first and goes back in when restored.
 */
let wasFullScreen = false
// While stepping out of full screen to minimize, Windows reports the change as
// a 'restore'. Without this flag the restore handler put it straight back
// into full screen, and MINO could never be minimized.
let tucking = false
function tuck() {
  if (!mainWindow || tucking) return
  wasFullScreen = mainWindow.isFullScreen() || wasFullScreen
  if (!mainWindow.isFullScreen()) {
    mainWindow.minimize()
    return
  }
  tucking = true
  let done = false
  const finish = () => {
    if (done) return
    done = true
    // Windows ignores a minimize sent while it is still animating out of
    // full screen, so keep asking until it has really happened.
    let tries = 0
    const attempt = () => {
      if (!mainWindow || mainWindow.isMinimized() || tries++ > 8) {
        setTimeout(() => { tucking = false }, 300)
        return
      }
      mainWindow.minimize()
      setTimeout(attempt, 200)
    }
    attempt()
  }
  mainWindow.once('leave-full-screen', finish)
  mainWindow.setFullScreen(false)
  // Some builds never send leave-full-screen; don't depend on it.
  setTimeout(finish, 350)
}

function showWindow() {
  if (!mainWindow) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  if (wasFullScreen) { mainWindow.setFullScreen(true); wasFullScreen = false }
  mainWindow.focus()
}

function toggleWindow() {
  if (!mainWindow) return
  if (mainWindow.isVisible() && !mainWindow.isMinimized() && mainWindow.isFocused()) tuck()
  else showWindow()
}

/** Bring MINO forward and start a turn — the interface's own Space shortcut. */
function talk() {
  showWindow()
  if (!unlocked) return
  setTimeout(() => {
    mainWindow.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Space' })
    mainWindow.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Space' })
  }, 120)
}

function lock() {
  unlocked = false
  mainWindow.loadFile(path.join(__dirname, 'lock.html'))
  showWindow()
  refreshTray()
}

function notify(title, body) {
  if (Notification.isSupported()) new Notification({ title, body, icon: iconPath('icon.png') }).show()
}

// -- the tray ----------------------------------------------------------------

function startsWithWindows() {
  return app.getLoginItemSettings({ path: process.execPath, args: [path.join(__dirname, 'main.cjs')] }).openAtLogin
}

function refreshTray() {
  if (!tray) return
  tray.setToolTip(`MINO — brain ${status.brain}`)
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Show MINO', accelerator: HOTKEY_TOGGLE, click: showWindow },
    { label: 'Talk to MINO', accelerator: HOTKEY_TALK, enabled: unlocked, click: talk },
    { label: 'Lock', enabled: unlocked, click: lock },
    { type: 'separator' },
    { label: `Brain: ${status.brain}`, enabled: false },
    { label: `Interface: ${status.face}`, enabled: false },
    { label: 'Restart the brain', click: () => restartBridge() },
    { label: 'Rebuild the interface', click: () => rebuildAndReload() },
    { label: 'Open the brain log', click: () => shell.openPath(bridgeLog) },
    { type: 'separator' },
    { label: 'Open the app globe', accelerator: HOTKEY_GLOBE, click: showLauncher },
    {
      label: 'Hide desktop icons',
      type: 'checkbox',
      checked: Boolean(settings.hideIcons),
      click: (item) => {
        saveSettings({ hideIcons: item.checked })
        desktopIcons(!item.checked)
      },
    },
    {
      label: 'Live wallpaper',
      type: 'checkbox',
      checked: settings.wallpaper !== false,
      click: (item) => {
        saveSettings({ wallpaper: item.checked })
        if (item.checked) createWallpaper()
        else destroyWallpaper()
      },
    },
    {
      label: 'Start with Windows',
      type: 'checkbox',
      checked: startsWithWindows(),
      click: (item) => {
        app.setLoginItemSettings({ openAtLogin: item.checked, path: process.execPath, args: [path.join(__dirname, 'main.cjs')] })
        refreshTray()
      },
    },
    { label: 'Quit MINO', click: () => { quitting = true; app.quit() } },
  ]))
}

// -- the live wallpaper -------------------------------------------------------

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json')
let settings = {}
function loadSettings() {
  try { settings = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) } catch { settings = {} }
}
function saveSettings(patch) {
  settings = { ...settings, ...patch }
  try {
    fs.mkdirSync(path.dirname(settingsFile()), { recursive: true })
    fs.writeFileSync(settingsFile(), JSON.stringify(settings))
  } catch { /* the setting just won't survive a restart */ }
}

let wallpaper = null
const wlog = (...a) => {
  try { fs.appendFileSync(path.join(logDir, 'desktop.log'), `${new Date().toISOString()} wallpaper: ${a.join(' ')}\n`) } catch { /* diagnostics only */ }
}
let wallpaperTimers = []

/**
 * A second, frameless window running desktop/wallpaper/, re-parented behind
 * the desktop icons by attach-wallpaper.ps1. It shows MINO's globe and HUD;
 * the voice stays in the main window, so there is still only one MINO
 * listening.
 */
function createWallpaper() {
  if (process.platform !== 'win32' || wallpaper || !faceUrl) return
  const { screen } = require('electron')
  const { bounds } = screen.getPrimaryDisplay()
  wallpaper = new BrowserWindow({
    ...bounds,
    frame: false,
    thickFrame: false,
    hasShadow: false,
    show: false,
    skipTaskbar: true,
    focusable: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    backgroundColor: '#01050a',
    title: 'MINO Wallpaper',
    webPreferences: {
      preload: path.join(__dirname, 'wallpaper-preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // It is never "visible" to Chromium once it lives behind the icons, so
      // without this it would freeze on its first frame.
      backgroundThrottling: false,
    },
  })
  wallpaper.setIgnoreMouseEvents(true)
  wallpaper.loadURL(`${faceUrl}/wallpaper/index.html`)
  wallpaper.once('ready-to-show', () => {
    wallpaper.showInactive()
    const handle = wallpaper.getNativeWindowHandle()
    const hwnd = handle.length >= 8 ? handle.readBigUInt64LE(0) : BigInt(handle.readUInt32LE(0))
    // Asynchronous on purpose: SetParent and SetWindowPos send messages to
    // this process's UI thread, so blocking it on spawnSync deadlocked until
    // the timeout.
    const child = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', path.join(__dirname, 'attach-wallpaper.ps1'), '-Hwnd', String(hwnd),
    ], { windowsHide: true })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    child.on('close', (code) => {
      const mode = out.trim().split(/\r?\n/).pop()
      wlog('attach', String(hwnd), 'mode', mode, 'exit', code, err.slice(0, 300))
      if (mode !== '24h2' && mode !== 'legacy') {
        notify('MINO', 'The live wallpaper could not be placed behind the desktop icons.')
        destroyWallpaper()
        return
      }
      sendWallpaperState({ host: os.hostname().toUpperCase() })
      startDesktopPointer(hwnd)
      if (settings.hideIcons) desktopIcons(false)
    })
  })
  wallpaper.on('closed', () => { wlog('closed'); wallpaper = null })
  wallpaper.webContents.on('render-process-gone', (_e, d) => wlog('renderer gone', d.reason, d.exitCode))
  wallpaper.webContents.on('did-fail-load', (_e, code, desc) => wlog('load failed', code, desc))
  startWallpaperFeed()
}

// -- clicking the wallpaper ---------------------------------------------------

let pointer = null

/**
 * The wallpaper sits beneath the icon layer and never receives the mouse, so
 * desktop-pointer.ps1 watches it instead and reports moves and clicks over the
 * bare desktop; they are handed to the page in its own CSS pixels, where it
 * hit-tests them against the orbiting apps.
 */
function startDesktopPointer(hwnd) {
  if (pointer) return
  const { screen } = require('electron')
  const scale = screen.getPrimaryDisplay().scaleFactor || 1
  pointer = spawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', path.join(__dirname, 'desktop-pointer.ps1'), '-Wallpaper', String(hwnd),
  ], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  let buf = ''
  pointer.stdout.on('data', (d) => {
    buf += d
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const [type, x, y] = buf.slice(0, i).trim().split(' ')
      buf = buf.slice(i + 1)
      if (type === 'cover') {
        // Covered by a maximised or full-screen window: stop drawing.
        sendWallpaperState({ visible: x === '0' })
        continue
      }
      if (wallpaper && !wallpaper.isDestroyed() && x !== undefined) {
        wallpaper.webContents.send('wallpaper:pointer', { type, x: Number(x) / scale, y: Number(y) / scale })
      }
    }
  })
  pointer.on('exit', () => { pointer = null })
}

function stopDesktopPointer() {
  if (!pointer) return
  try { pointer.stdin.end() } catch { /* already gone */ }
  try { pointer.kill() } catch { /* already gone */ }
  pointer = null
}

/** Show or hide the ordinary desktop icons, so the globe can be the desktop. */
function desktopIcons(show) {
  spawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', path.join(__dirname, 'desktop-pointer.ps1'), '-Icons', show ? 'show' : 'hide',
  ], { windowsHide: true, stdio: 'ignore' })
}

// -- the globe launcher (Ctrl+Alt+G) -------------------------------------------

let launcher = null

function createLauncher() {
  if (launcher || !faceUrl) return
  const { screen } = require('electron')
  const { bounds } = screen.getPrimaryDisplay()
  launcher = new BrowserWindow({
    ...bounds,
    frame: false,
    show: false,
    transparent: true,
    backgroundColor: '#00000000',
    skipTaskbar: true,
    alwaysOnTop: true,
    resizable: false,
    movable: false,
    fullscreenable: false,
    title: 'MINO Globe',
    webPreferences: {
      preload: path.join(__dirname, 'wallpaper-preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  launcher.setAlwaysOnTop(true, 'screen-saver')
  launcher.loadURL(`${faceUrl}/wallpaper/index.html?mode=launcher`)
  launcher.on('blur', () => hideLauncher())
  launcher.on('closed', () => { launcher = null })
}

function showLauncher() {
  if (!launcher) createLauncher()
  if (!launcher) return
  const reveal = () => {
    launcher.show()
    launcher.focus()
    launcher.webContents.send('wallpaper:state', { visible: true, opened: Date.now() })
  }
  if (launcher.webContents.isLoading()) launcher.webContents.once('did-finish-load', reveal)
  else reveal()
}

function hideLauncher() {
  if (!launcher || !launcher.isVisible()) return
  launcher.webContents.send('wallpaper:state', { visible: false })
  launcher.hide()
}

function toggleLauncher() {
  if (launcher && launcher.isVisible()) hideLauncher()
  else showLauncher()
}

ipcMain.handle('apps:snapshot', () => apps.snapshot())
ipcMain.handle('apps:launch', (event, key) => {
  const ok = apps.launch(key)
  if (ok && launcher && event.sender === launcher.webContents) hideLauncher()
  return ok
})
ipcMain.handle('apps:favourite', (_e, key) => apps.toggleFavourite(key))
ipcMain.handle('launcher:hide', () => hideLauncher())

apps.onChange((snapshot) => {
  for (const w of [wallpaper, launcher]) {
    if (w && !w.isDestroyed()) w.webContents.send('apps:changed', snapshot)
  }
})

function destroyWallpaper() {
  stopDesktopPointer()
  for (const t of wallpaperTimers) clearInterval(t)
  wallpaperTimers = []
  if (wallpaper && !wallpaper.isDestroyed()) wallpaper.destroy()
  wallpaper = null
}

function sendWallpaperState(state) {
  if (wallpaper && !wallpaper.isDestroyed()) wallpaper.webContents.send('wallpaper:state', state)
}

/** Live numbers for the HUD: system load, links, and what MINO has been doing. */
function startWallpaperFeed() {
  let prev = os.cpus().map((c) => c.times)
  const sample = () => {
    const now = os.cpus().map((c) => c.times)
    let busy = 0
    let total = 0
    now.forEach((t, i) => {
      const p = prev[i] || t
      const d = (k) => t[k] - p[k]
      const all = d('user') + d('nice') + d('sys') + d('idle') + d('irq')
      total += all
      busy += all - d('idle')
    })
    prev = now
    let disk = null
    try {
      const s = fs.statfsSync('C:\\')
      disk = Math.round((1 - s.bavail / s.blocks) * 100)
    } catch { /* not fatal */ }
    const online = Object.values(os.networkInterfaces()).flat().some((i) => i && !i.internal && i.family === 'IPv4')
    sendWallpaperState({
      cpu: total ? Math.round((busy / total) * 100) : 0,
      mem: Math.round((1 - os.freemem() / os.totalmem()) * 100),
      disk,
      uptime: Math.round(os.uptime()),
      brain: status.brain,
      net: online ? 'online' : 'offline',
      activity: readActivity(),
      voice: voiceEngine(),
    })
  }
  const phone = () => {
    const adb = path.join(root, '.mino', 'platform-tools', 'adb.exe')
    if (!fs.existsSync(adb)) return sendWallpaperState({ phone: null })
    const r = spawnSync(adb, ['devices', '-l'], { windowsHide: true, encoding: 'utf8', timeout: 8000 })
    const line = (r.stdout || '').split(/\r?\n/).slice(1).find((l) => /\sdevice\s/.test(l + ' '))
    const model = line && (line.match(/model:(\S+)/) || [])[1]
    sendWallpaperState({ phone: line ? `${model || 'android'} ${line.includes(':') ? 'wi-fi' : 'usb'}` : null })
  }
  // Anything sent before the page has loaded is lost, so fill the HUD again
  // the moment it is ready instead of waiting out the next interval.
  wallpaper?.webContents.on('did-finish-load', () => {
    sendWallpaperState({ host: os.hostname().toUpperCase() })
    sample()
    phone()
  })
  wallpaperTimers.push(setInterval(sample, 2000), setInterval(phone, 20000))
}

/** The last few asks, replies and finished tasks, from the brain's own log. */
function readActivity() {
  try {
    const stat = fs.statSync(bridgeLog)
    const fd = fs.openSync(bridgeLog, 'r')
    const len = Math.min(stat.size, 16384)
    const buf = Buffer.alloc(len)
    fs.readSync(fd, buf, 0, len, stat.size - len)
    fs.closeSync(fd)
    const items = []
    for (const line of buf.toString('utf8').split(/\r?\n/)) {
      let m
      if ((m = line.match(/^\[mino\] ask \S+: (.*)$/))) items.push({ kind: 'you', text: m[1] })
      else if ((m = line.match(/^\[mino\] reply \S+: (.+)$/))) items.push({ kind: 'mino', text: m[1] })
      else if ((m = line.match(/^\[mino\] task done in (\d+)s: (.+)$/))) items.push({ kind: 'task', text: `${m[2]} (${m[1]}s)` })
    }
    return items.slice(-6)
  } catch {
    return []
  }
}

function voiceEngine() {
  try {
    const log = fs.readFileSync(bridgeLog, 'utf8')
    // Only since the brain last started: earlier refusals may be resolved.
    const tail = log.slice(Math.max(0, log.lastIndexOf('desktop starting the bridge')))
    const benched = [...tail.matchAll(/^\[mino\] voice: (ElevenLabs|Groq)/gm)].map((m) => m[1])
    if (benched.includes('ElevenLabs') && benched.includes('Groq')) return 'system'
    if (benched.includes('ElevenLabs')) return 'groq neural'
    return 'elevenlabs'
  } catch {
    return 'elevenlabs'
  }
}

function createTray() {
  const image = nativeImage.createFromPath(iconPath('tray.png'))
  tray = new Tray(image.isEmpty() ? nativeImage.createEmpty() : image.resize({ width: 16, height: 16 }))
  tray.on('click', toggleWindow)
  refreshTray()
}

// -- wiring ------------------------------------------------------------------

ipcMain.handle('mino:unlock', (_event, attempt) => {
  if (String(attempt) !== passcode) return false
  if (!faceUrl) return 'wait'
  unlocked = true
  mainWindow.loadURL(faceUrl)
  refreshTray()
  return true
})
ipcMain.handle('mino:status', () => status)

/** Exit for real: brain, wallpaper, tray, everything. */
function quitMino() {
  quitting = true
  app.quit()
}
ipcMain.handle('mino:quit', () => quitMino())
ipcMain.handle('mino:hide', () => tuck())

/**
 * "Exit MINO" said out loud: the brain cannot reach this process, so it drops
 * a file in .mino and this watches for it.
 */
function watchQuitRequests() {
  const flag = path.join(logDir, 'quit-request')
  try { fs.unlinkSync(flag) } catch { /* none pending */ }
  fs.mkdirSync(logDir, { recursive: true })
  fs.watch(logDir, (_event, name) => {
    if (name !== 'quit-request' || !fs.existsSync(flag)) return
    try { fs.unlinkSync(flag) } catch { /* already taken */ }
    // Let the goodbye finish playing first.
    setTimeout(quitMino, 2500)
  })
}

app.on('second-instance', showWindow)

app.whenReady().then(async () => {
  // This is MINO's own window: the microphone and camera are the point.
  const allowed = new Set(['media', 'microphone', 'camera', 'notifications', 'clipboard-sanitized-write', 'fullscreen', 'speaker-selection'])
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => callback(allowed.has(permission)))
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => allowed.has(permission))

  loadSettings()
  createWindow()
  createTray()
  globalShortcut.register(HOTKEY_TOGGLE, toggleWindow)
  globalShortcut.register(HOTKEY_TALK, talk)
  globalShortcut.register(HOTKEY_GLOBE, toggleLauncher)
  globalShortcut.register('CommandOrControl+Alt+Q', quitMino)
  watchQuitRequests()
  apps.init().catch(() => {})

  await Promise.all([
    startBridge().catch((err) => setStatus('brain', `failed: ${err.message}`)),
    startFace()
      .then(() => { if (settings.wallpaper !== false) createWallpaper() })
      .catch((err) => setStatus('face', `failed: ${err.message}`)),
  ])

  // A brain this app did not start has no exit handler here, so watch it: if
  // it stops answering, start one of our own rather than sit there deaf.
  let checking = false
  setInterval(async () => {
    if (checking || quitting || bridge) return
    checking = true
    try {
      if (!(await probe(`http://127.0.0.1:${BRIDGE_PORT}/health`, 3000))) {
        setStatus('brain', 'lost — restarting')
        await startBridge()
      }
    } finally {
      checking = false
    }
  }, 15_000)
})

// The tray keeps MINO alive with no window; only Quit ends it.
app.on('window-all-closed', () => {})
app.on('before-quit', () => {
  quitting = true
  saveBounds()
  globalShortcut.unregisterAll()
  // Never leave the user with an empty desktop after MINO has gone.
  if (settings.hideIcons) spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'desktop-pointer.ps1'), '-Icons', 'show'], { windowsHide: true, timeout: 15000 })
  destroyWallpaper()
  if (launcher && !launcher.isDestroyed()) launcher.destroy()
  stopBridge()
  if (phoneFace) spawnSync("taskkill", ["/pid", String(phoneFace.pid), "/T", "/F"], { windowsHide: true })
  server.close()
})
