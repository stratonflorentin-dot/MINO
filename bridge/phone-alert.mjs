/**
 * A free stand-in for a phone call: make the paired Android phone get the
 * user's attention and say MINO's message out loud.
 *
 * Over ADB alone (USB or Wireless debugging), no account and no app: wake the
 * screen, raise the media volume, vibrate, post a notification carrying the
 * message, then play the message spoken in MINO's own voice — synthesised by
 * this bridge's /tts route, pushed to the phone, and opened in its media
 * player. Each step is best-effort, because which shell commands exist varies
 * by Android version and maker; the result says which ones landed.
 */

import { spawn } from 'node:child_process'
import { connect as tlsConnect } from 'node:tls'
import { existsSync } from 'node:fs'
import { readFile, unlink, writeFile } from 'node:fs/promises'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PROJECT = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const ADB = (() => {
  const bundled = join(PROJECT, '.mino', 'platform-tools', 'adb.exe')
  return existsSync(bundled) ? bundled : 'adb'
})()
const BRIDGE = `http://127.0.0.1:${Number(process.env.JARVIS_BRIDGE_PORT ?? 8787)}`

function adb(args, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const child = spawn(ADB, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error('adb timed out'))
    }, timeoutMs)
    child.once('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve(out.trim())
      else reject(new Error(err.trim() || out.trim() || `adb exited ${code}`))
    })
  })
}

/** Quote for the phone's sh: single quotes, with embedded ones closed and escaped. */
const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`

const PHONE_FILE = join(PROJECT, '.mino', 'phone.json')

async function listDevices() {
  const out = await adb(['devices'], 8000).catch(() => '')
  return out
    .split(/\r?\n/)
    .slice(1)
    .map((l) => l.trim().split(/\s+/))
    .filter(([serial, state]) => serial && state === 'device')
    .map(([serial]) => serial)
}

/**
 * The phone to talk to, reconnecting over Wi-Fi if the link has dropped.
 *
 * The same phone shows up twice while it is plugged in — once by USB serial,
 * once as ip:5555 — and adb refuses an unqualified command with "more than one
 * device". USB is preferred when present; the Wi-Fi address is remembered so
 * a dropped link (the phone sleeping, the PC restarting) can be redialled.
 */
export async function connectedDevice() {
  let devices = await listDevices()
  const wifi = devices.find((d) => /^\d+\.\d+\.\d+\.\d+:\d+$/.test(d))
  if (wifi) await writeFile(PHONE_FILE, JSON.stringify({ address: wifi })).catch(() => {})
  if (!devices.length) {
    try {
      const { address } = JSON.parse(await readFile(PHONE_FILE, 'utf8'))
      if (address) await adb(['connect', address], 10000).catch(() => {})
      devices = await listDevices()
    } catch { /* never connected over Wi-Fi */ }
  }
  return devices.find((d) => !d.includes(':')) ?? devices[0] ?? null
}

export async function phoneAlert({ message, speak = true }) {
  const text = String(message ?? '').trim().slice(0, 400)
  if (!text) throw new Error('Give the alert a short message.')
  const serial = await connectedDevice()
  if (!serial) {
    throw new Error(
      'No phone is connected. On the phone: Settings > Developer options > Wireless debugging > Pair device with pairing code, then give MINO the IP:port and six-digit code (phone_pair), and connect (phone_connect).',
    )
  }
  const shell = (cmd, t) => adb(['-s', serial, 'shell', cmd], t)
  const done = []
  const failed = []
  const step = async (name, fn) => {
    try {
      await fn()
      done.push(name)
    } catch {
      failed.push(name)
    }
  }

  await step('woke the screen', () => shell('input keyevent KEYCODE_WAKEUP'))
  await step('raised the volume', () =>
    shell('cmd media_session volume --stream 3 --set 15 || media volume --stream 3 --set 15'),
  )
  await step('vibrated', () =>
    shell('cmd vibrator_manager synced -f oneshot 1500 || cmd vibrator vibrate 1500 mino || cmd vibrator vibrate 1500'),
  )
  await step('posted a notification', () =>
    shell(`cmd notification post -S bigtext -t ${sq('MINO')} mino_alert ${sq(text)}`),
  )

  if (speak) {
    await step('spoke the message', async () => {
      const res = await fetch(`${BRIDGE}/tts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:5174' },
        body: JSON.stringify({ text: `MINO here. ${text}` }),
        signal: AbortSignal.timeout(30_000),
      })
      if (!res.ok) throw new Error(`speech ${res.status}`)
      const ext = /wav/.test(res.headers.get('content-type') ?? '') ? 'wav' : 'mp3'
      const local = join(tmpdir(), `mino-alert-${Date.now()}.${ext}`)
      await writeFile(local, Buffer.from(await res.arrayBuffer()))
      const remote = `/sdcard/Download/mino-alert.${ext}`
      try {
        await adb(['-s', serial, 'push', local, remote], 30000)
      } finally {
        await unlink(local).catch(() => {})
      }
      await shell(
        `am start -a android.intent.action.VIEW -d ${sq(`file://${remote}`)} -t ${ext === 'wav' ? 'audio/wav' : 'audio/mpeg'}`,
      )
    })
  }

  if (!done.length) throw new Error(`The phone did not respond to any alert step (${failed.join(', ')}).`)
  return `Phone alerted: ${done.join(', ')}.${failed.length ? ` Could not: ${failed.join(', ')}.` : ''}`
}

// -- apps -----------------------------------------------------------------------

/** Spoken names for apps whose package names do not say what they are. */
const APP_ALIASES = {
  simbanking: 'apps.crdbbank.com.mobapp', 'crdb': 'apps.crdbbank.com.mobapp', 'crdb bank': 'apps.crdbbank.com.mobapp',
  whatsapp: 'com.whatsapp', 'whatsapp business': 'com.whatsapp.w4b', instagram: 'com.instagram.android',
  facebook: 'com.facebook.katana', youtube: 'com.google.android.youtube', gmail: 'com.google.android.gm',
  chrome: 'com.android.chrome', maps: 'com.google.android.apps.maps', camera: 'com.oplus.camera',
  phone: 'com.android.dialer', dialer: 'com.android.dialer', messages: 'com.google.android.apps.messaging',
  settings: 'com.android.settings', 'play store': 'com.android.vending', mino: 'com.mino.phone',
  'm-pesa': 'com.vodacom.mpesa', mpesa: 'com.vodacom.mpesa', tiktok: 'com.zhiliaoapp.musically', telegram: 'org.telegram.messenger',
}

/**
 * Open an app on the phone by name. Banking and payment apps are opened and
 * left to the user: MINO never types a PIN or confirms a payment in them.
 */
export async function phoneOpenApp({ name }) {
  const serial = await connectedDevice()
  if (!serial) throw new Error(NO_PHONE)
  const want = String(name ?? '').toLowerCase().replace(/\bapp\b/g, '').trim()
  const packages = (await adb(['-s', serial, 'shell', 'pm list packages'], 20000))
    .split(/\r?\n/).map((l) => l.replace(/^package:/, '').trim()).filter(Boolean)
  let pkg = APP_ALIASES[want] && packages.includes(APP_ALIASES[want]) ? APP_ALIASES[want] : null
  if (!pkg) {
    const words = want.split(/\s+/).filter((w) => w.length > 1)
    pkg = packages.find((p) => words.every((w) => p.toLowerCase().includes(w))) ?? null
  }
  if (!pkg) return `No app on the phone matches "${name}".`
  await adb(['-s', serial, 'shell', 'input keyevent KEYCODE_WAKEUP'], 8000).catch(() => {})
  await adb(['-s', serial, 'shell', `monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`], 20000)
  const money = /bank|pay|mpesa|wallet|finance|money/i.test(pkg + ' ' + want)
  return `Opened ${name} on the phone.` + (money ? ' This is a banking/payment app: the user must enter their PIN and confirm any transaction themselves. Do not type PINs, amounts or confirmations into it.' : '')
}

// -- what the phone needs to wake the PC ------------------------------------------

/** SHA-256 of the PC's TLS certificate, for the phone to pin. */
function certFingerprint() {
  return new Promise((resolve) => {
    const s = tlsConnect({ host: '127.0.0.1', port: 5443, rejectUnauthorized: false }, () => {
      const fp = s.getPeerCertificate()?.fingerprint256 ?? ''
      s.destroy()
      resolve(fp.replace(/:/g, ''))
    })
    s.on('error', () => resolve(''))
    s.setTimeout(4000, () => { s.destroy(); resolve('') })
  })
}

/** This PC's MAC address on the network the phone uses (for Wake-on-LAN). */
function macFor(host) {
  const nic = Object.values(networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && i.address === host)
  return nic?.mac && nic.mac !== '00:00:00:00:00:00' ? nic.mac : ''
}

/** Extra intent arguments carrying the pin and MAC, appended to `am start`. */
async function wakeExtras(host) {
  const pin = await certFingerprint()
  const mac = macFor(host)
  return `${pin ? ` --es pin ${pin}` : ''}${mac ? ` --es mac ${mac}` : ''}`
}

// -- calls ----------------------------------------------------------------------

const NO_PHONE = 'No phone is connected. Plug it in once, or pair it over Wireless debugging.'

/** This PC's address on the phone's network, so the phone can reach MINO. */
function lanAddressFor(serial) {
  const phoneNet = (serial.match(/^(\d+\.\d+\.\d+)\./) || [])[1]
  const mine = Object.values(networkInterfaces()).flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => i.address)
  return mine.find((a) => phoneNet && a.startsWith(`${phoneNet}.`)) ??
    mine.find((a) => /^(192\.168|10\.|172\.(1[6-9]|2\d|3[01]))/.test(a) && !a.startsWith('192.168.137.')) ??
    mine[0]
}

/**
 * "MINO, call me": ring the phone like an incoming call, then open MINO's own
 * voice screen on it. The user answers by tapping INITIALISE (the phone's
 * browser will only open the microphone on a tap) and from then on talks to
 * MINO two-way through the phone, anywhere on the same Wi-Fi.
 */
export async function phoneVoiceCall({ reason } = {}) {
  const serial = await connectedDevice()
  if (!serial) throw new Error(NO_PHONE)
  const host = lanAddressFor(serial)
  if (!host) throw new Error('This PC has no network address the phone can reach.')
  // The phone door is locked; the key travels over ADB, which the phone has
  // already authorised, and is swapped for a cookie on first use.
  const keyFile = join(PROJECT, '.mino', 'access-key')
  const key = existsSync(keyFile) ? (await readFile(keyFile, 'utf8')).trim() : ''
  const url = `https://${host}:5443/${key ? `?key=${key}` : ''}`
  const shellRun = (cmd, t = 20000) => adb(['-s', serial, 'shell', cmd], t)

  // The MINO app: rings like a call and answers into MINO full screen, no
  // browser. Installed from .mino/android/MINO.apk the first time.
  const APK = join(PROJECT, '.mino', 'android', 'MINO.apk')
  let haveApp = /com\.mino\.phone/.test(await shellRun('pm list packages com.mino.phone').catch(() => ''))
  if (!haveApp && existsSync(APK)) {
    await adb(['-s', serial, 'install', '-r', APK], 120000).catch(() => {})
    haveApp = /com\.mino\.phone/.test(await shellRun('pm list packages com.mino.phone').catch(() => ''))
  }
  if (haveApp) {
    await shellRun('pm grant com.mino.phone android.permission.RECORD_AUDIO').catch(() => {})
    await shellRun('input keyevent KEYCODE_WAKEUP').catch(() => {})
    await shellRun(
      `am start -n com.mino.phone/.MainActivity --es url ${sq(url)} --ez ring true --es reason ${sq(reason ? `MINO is calling: ${reason}` : 'MINO is calling')}${await wakeExtras(host)}`,
    )
    return 'The MINO app is ringing on the phone. When the user taps ANSWER they are talking to MINO.'
  }

  await phoneAlert({ message: reason ? `MINO is calling: ${reason}. Tap INITIALISE to talk.` : 'MINO is calling. Tap INITIALISE to talk.' })
    .catch(() => {})
  const shell = (cmd) => adb(['-s', serial, 'shell', cmd], 20000)
  // Chrome by package when it is there, so the page opens in the browser the
  // certificate was accepted in; any browser otherwise.
  await shell(`am start -a android.intent.action.VIEW -d ${sq(url)} -p com.android.chrome`)
    .catch(() => shell(`am start -a android.intent.action.VIEW -d ${sq(url)}`))
  return `Rang the phone and opened MINO's voice screen at https://${host}:5443. The user taps INITIALISE to answer. If the phone shows a certificate warning, they tap Advanced, then Proceed, once.`
}

/** The phone's contacts matching a name, as [{ name, number }]. */
export async function findContacts(name) {
  const serial = await connectedDevice()
  if (!serial) throw new Error(NO_PHONE)
  const out = await adb(['-s', serial, 'shell', 'content query --uri content://com.android.contacts/data/phones --projection display_name:data1'], 20000)
  const q = String(name).toLowerCase().replace(/[^a-z0-9 ]/g, '').trim()
  const seen = new Set()
  const rows = []
  for (const line of out.split(/\r?\n/)) {
    const m = line.match(/display_name=(.*?), data1=(.*)$/)
    if (!m) continue
    const display = m[1].trim()
    const number = m[2].replace(/[^\d+]/g, '')
    const key = `${display}|${number.slice(-9)}`
    if (seen.has(key)) continue
    seen.add(key)
    const plain = display.toLowerCase().replace(/[^a-z0-9 ]/g, '').trim()
    if (plain === q || plain.includes(q) || q.split(' ').every((w) => plain.includes(w))) rows.push({ name: display, number, exact: plain === q })
  }
  return rows.sort((a, b) => b.exact - a.exact)
}

/**
 * Place a real SIM call from the phone's dialer, to a number or a contact.
 * The user talks to the person themselves; Android gives no app the call's
 * audio without root, so MINO cannot speak inside it.
 */
export async function phoneDial({ to }) {
  const serial = await connectedDevice()
  if (!serial) throw new Error(NO_PHONE)
  const raw = String(to ?? '').trim()
  let number = raw.replace(/[^\d+*#]/g, '')
  let who = raw
  if (number.replace(/\D/g, '').length < 3) {
    const matches = await findContacts(raw)
    if (!matches.length) return `No contact on the phone matches "${raw}".`
    const distinct = [...new Map(matches.map((m) => [m.name, m])).values()]
    if (distinct.length > 1 && !matches[0].exact) {
      return `Several contacts match "${raw}": ${distinct.slice(0, 6).map((m) => m.name).join(', ')}. Ask which one.`
    }
    number = matches[0].number
    who = matches[0].name
  }
  await adb(['-s', serial, 'shell', 'input keyevent KEYCODE_WAKEUP'], 8000).catch(() => {})
  await adb(['-s', serial, 'shell', `am start -a android.intent.action.CALL -d ${sq(`tel:${number}`)}`], 20000)
  return `Calling ${who} from the phone's dialer. If the phone asks which SIM, the user picks one there.`
}
