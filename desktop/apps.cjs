/**
 * The programs on MINO's globe: everything in the Start menu plus the user's
 * desktop shortcuts, with icons, a favourites set for the orbit, and launch.
 *
 * The Start-menu scan (list-apps.ps1) takes half a minute, so its result is
 * cached in userData and refreshed in the background on every start; the
 * globe draws from the cache immediately.
 */

const { app, shell } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')

const cacheFile = () => path.join(app.getPath('userData'), 'apps.json')
const favFile = () => path.join(app.getPath('userData'), 'favourites.json')

/** What goes on the orbit before the user has chosen: common, if installed. */
const DEFAULT_FAVOURITES = [
  'Google Chrome', 'File Explorer', 'Visual Studio Code', 'Word', 'Excel', 'PowerPoint', 'Microsoft Edge',
  'WhatsApp', 'Spotify', 'Telegram', 'Settings', 'Terminal', 'Calculator', 'Photos', 'Copilot', 'ChatGPT',
  'Notepad', 'Camera', 'Clock',
]
const SELF = /^(mino|jarvis|electron)$/i
const MAX_ORBIT = 18

let catalogue = []
let favourites = null
let refreshing = null
const listeners = new Set()

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) } catch { return fallback }
}

/**
 * A shortcut's own icon. Asking Windows for the .lnk file's icon returns a
 * generic page for many of them (Chrome web-app shortcuts especially), so
 * read where it points: its explicit icon file if it has one, else its target.
 */
async function shortcutIcon(file) {
  const { nativeImage } = require('electron')
  const png = (img) => (img && !img.isEmpty() ? img.resize({ width: 64, height: 64, quality: 'best' }).toPNG().toString('base64') : null)
  if (/\.lnk$/i.test(file)) {
    try {
      const link = shell.readShortcutLink(file)
      if (link.icon && fs.existsSync(link.icon)) {
        const fromIco = /\.(ico|png)$/i.test(link.icon) ? png(nativeImage.createFromPath(link.icon)) : null
        if (fromIco) return fromIco
        const fromFile = png(await app.getFileIcon(link.icon, { size: 'large' }).catch(() => null))
        if (fromFile) return fromFile
      }
      if (link.target && fs.existsSync(link.target)) {
        const fromTarget = png(await app.getFileIcon(link.target, { size: 'large' }).catch(() => null))
        if (fromTarget) return fromTarget
      }
    } catch { /* fall through to the shortcut itself */ }
  }
  return png(await app.getFileIcon(file, { size: 'large' }).catch(() => null))
}

/** Desktop .lnk/.url files: the user's own picks, launched by path. */
async function desktopShortcuts() {
  const dirs = [app.getPath('desktop'), path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Desktop')]
  const out = []
  for (const dir of dirs) {
    let names = []
    try { names = fs.readdirSync(dir) } catch { continue }
    for (const file of names) {
      if (!/\.(lnk|url)$/i.test(file)) continue
      const name = file.replace(/\.(lnk|url)$/i, '')
      if (SELF.test(name)) continue
      const full = path.join(dir, file)
      out.push({ name, path: full, icon: await shortcutIcon(full), desktop: true })
    }
  }
  return out
}

function merge(startApps, shortcuts) {
  const byName = new Map()
  for (const a of startApps) if (!SELF.test(a.name)) byName.set(a.name.toLowerCase(), a)
  for (const s of shortcuts) {
    const same = byName.get(s.name.toLowerCase())
    if (same) same.desktop = true
    else byName.set(s.name.toLowerCase(), s)
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}

function scanStartMenu() {
  return new Promise((resolve) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'list-apps.ps1')], { windowsHide: true })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    child.on('close', () => {
      try {
        const parsed = JSON.parse(out.replace(/^\uFEFF/, ''))
        resolve(Array.isArray(parsed) ? parsed : [parsed])
      } catch {
        resolve(null)
      }
    })
    child.on('error', () => resolve(null))
  })
}

function keyOf(a) {
  return a.id ? `id:${a.id}` : `path:${a.path}`
}

function orbit() {
  const favs = favourites ?? defaultFavourites()
  return favs.map((k) => catalogue.find((a) => keyOf(a) === k)).filter(Boolean).slice(0, MAX_ORBIT)
}

function defaultFavourites() {
  const picks = []
  for (const a of catalogue) if (a.desktop) picks.push(keyOf(a))
  for (const n of DEFAULT_FAVOURITES) {
    const a = catalogue.find((x) => x.name.toLowerCase() === n.toLowerCase())
    if (a && !picks.includes(keyOf(a))) picks.push(keyOf(a))
  }
  return picks.slice(0, MAX_ORBIT)
}

function snapshot() {
  return {
    orbit: orbit().map((a) => ({ key: keyOf(a), name: a.name, icon: a.icon })),
    all: catalogue.map((a) => ({ key: keyOf(a), name: a.name, icon: a.icon, fav: (favourites ?? defaultFavourites()).includes(keyOf(a)) })),
  }
}

function emit() {
  const s = snapshot()
  for (const fn of listeners) fn(s)
}

async function refresh() {
  if (refreshing) return refreshing
  refreshing = (async () => {
    const [startApps, shortcuts] = await Promise.all([scanStartMenu(), desktopShortcuts()])
    if (startApps) {
      catalogue = merge(startApps, shortcuts)
      try { fs.writeFileSync(cacheFile(), JSON.stringify(startApps)) } catch { /* cache only */ }
      emit()
    }
    refreshing = null
  })()
  return refreshing
}

module.exports = {
  /** Load the cache at once, then rescan in the background. */
  async init() {
    favourites = readJson(favFile(), null)
    const cached = readJson(cacheFile(), null)
    catalogue = merge(cached || [], await desktopShortcuts())
    emit()
    refresh()
  },
  snapshot,
  onChange(fn) {
    listeners.add(fn)
    return () => listeners.delete(fn)
  },
  launch(key) {
    const a = catalogue.find((x) => keyOf(x) === key)
    if (!a) return false
    if (a.path) shell.openPath(a.path)
    else spawn('explorer.exe', [`shell:AppsFolder\\${a.id}`], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
    return true
  },
  toggleFavourite(key) {
    const favs = favourites ?? defaultFavourites()
    favourites = favs.includes(key) ? favs.filter((k) => k !== key) : [...favs, key].slice(-MAX_ORBIT)
    try { fs.writeFileSync(favFile(), JSON.stringify(favourites)) } catch { /* in memory still */ }
    emit()
  },
}
