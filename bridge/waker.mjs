/**
 * The PC's doorbell for MINO: a tiny always-on listener (started at sign-in
 * from the Startup folder) that lets the phone start MINO when it is not
 * running. It does one thing — launch the desktop app — and only for a
 * request that carries the access key, over TLS with the face certificate.
 *
 *   POST https://<pc>:5450/wake   header x-mino-key: <key>
 *     → { running: true }   MINO was already up
 *     → { starting: true }  launched; it answers in about half a minute
 */

import { createServer } from 'node:https'
import { request } from 'node:http'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { timingSafeEqual } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.MINO_WAKER_PORT) || 5450
const CERT = join(ROOT, '.mino', 'face.pfx')
const KEY_FILE = join(ROOT, '.mino', 'access-key')
const ELECTRON = join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe')

const key = () => Buffer.from(readFileSync(KEY_FILE, 'utf8').trim())
function keyOk(given) {
  if (!existsSync(KEY_FILE)) return false
  const k = key()
  const g = Buffer.from(String(given ?? ''))
  return g.length === k.length && timingSafeEqual(g, k)
}

function brainUp() {
  return new Promise((resolve) => {
    const req = request({ host: '127.0.0.1', port: 8787, path: '/health', timeout: 1500 }, (res) => {
      res.resume()
      resolve(res.statusCode === 200)
    })
    req.on('timeout', () => req.destroy())
    req.on('error', () => resolve(false))
    req.end()
  })
}

let lastLaunch = 0
function launchMino() {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  // A second launch while MINO is running just brings its window forward
  // (single-instance lock), so this is safe even if the health probe missed.
  spawn(ELECTRON, [join(ROOT, 'desktop', 'main.cjs')], { cwd: ROOT, env, detached: true, stdio: 'ignore' }).unref()
  lastLaunch = Date.now()
}

const json = (res, code, body) => {
  res.writeHead(code, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

createServer({ pfx: readFileSync(CERT), passphrase: process.env.MINO_FACE_CERT_PASS ?? 'mino-local' }, async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/wake') return json(res, 404, { error: 'not found' })
  if (!keyOk(req.headers['x-mino-key'])) {
    console.warn(`[waker] refused ${req.socket.remoteAddress}`)
    return json(res, 403, { error: 'locked' })
  }
  if (await brainUp()) return json(res, 200, { running: true })
  if (Date.now() - lastLaunch < 60_000) return json(res, 200, { starting: true })
  console.log(`[waker] starting MINO for ${req.socket.remoteAddress}`)
  launchMino()
  json(res, 200, { starting: true })
}).listen(PORT, '0.0.0.0', () => console.log(`[waker] listening on ${PORT}`))
