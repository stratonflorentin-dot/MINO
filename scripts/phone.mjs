/**
 * Prints the address MINO answers on for the phone, and draws it as a QR code.
 *
 * The address is not a fixed thing: the TLS front is on a port, on whichever
 * IPv4 address the router has leased this machine today, and a hotspot puts it
 * somewhere else entirely. Typing that into a phone is the step where this
 * stops happening, so it is printed and drawn instead.
 *
 * The QR is written under .mino/ — it is a picture of one day's lease on one
 * network and is private runtime state, so it must not be committed.
 */

import QRCode from 'qrcode'
import { networkInterfaces } from 'node:os'
import { spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PROJECT = join(dirname(fileURLToPath(import.meta.url)), '..')
const PRIVATE = join(PROJECT, '.mino')
const PORT = Number(process.env.MINO_FACE_TLS_PORT) || 5443
const OUT = join(PRIVATE, 'phone-qr.png')
mkdirSync(PRIVATE, { recursive: true })

/** Link-local addresses are an interface talking to itself; nothing can reach them. */
const usable = Object.values(networkInterfaces())
  .flat()
  .filter((i) => i && i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.'))
  .map((i) => i.address)

/**
 * Which of them is actually connected to something.
 *
 * A machine with a hotspot, a VPN and Wi-Fi has several addresses and usually
 * only one of them leads to the phone. The one with a default route is the one
 * to put in the QR; the rest are still listed, because "the other one" is
 * exactly what you want when this guess is wrong.
 */
const routed = (() => {
  const query =
    "(Get-NetIPConfiguration -ErrorAction SilentlyContinue | " +
    "Where-Object { $_.IPv4DefaultGateway -ne $null -and $_.NetAdapter.Status -eq 'Up' } | " +
    'ForEach-Object { $_.IPv4Address.IPAddress })'
  const out = spawnSync('powershell.exe', ['-NoProfile', '-Command', query], {
    encoding: 'utf8',
  })
  if (out.status !== 0 || !out.stdout) return []
  return out.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => usable.includes(l))
})()

const ordered = [...new Set([...routed, ...usable])]

if (!ordered.length) {
  console.error('No network address found — is this machine on a network at all?')
  process.exit(1)
}

const url = `https://${ordered[0]}:${PORT}`

console.log(`\nMINO on your phone: ${url}\n`)
for (const address of ordered.slice(1)) {
  console.log(`  (another network here: https://${address}:${PORT})`)
}
console.log(
  '\n  1. Put the phone on the same Wi-Fi as this computer.\n' +
    '  2. Scan the code shown or open .mino\\phone-qr.png.\n' +
    '  3. Chrome will warn about the certificate. Tap Advanced, then Proceed.\n' +
    '     That warning is expected: it is a certificate for this machine alone,\n' +
    '     and it is what lets the phone use its microphone.\n' +
    '  4. Tap INITIALISE and say "Hey MINO", or hold the talk button.\n',
)

await QRCode.toFile(OUT, url, { width: 640, margin: 2, color: { dark: '#01060c', light: '#ffffff' } })
console.log(`Saved to ${OUT}\n`)

const opened = spawnSync('cmd.exe', ['/c', 'start', '', OUT], { stdio: 'ignore' })
if (opened.error) console.log('Open the saved QR image manually if it did not appear.')
