// Zoomed side view of the mouth region (raw coords) to bound the slab.
import fs from 'node:fs'
import sharp from 'sharp'

const lines = fs.readFileSync('scripts/assets/LeePerrySmith.obj', 'utf8').split('\n')
const verts = []
const tris = []
for (const l of lines) {
  if (l.startsWith('v ')) {
    const [, x, y, z] = l.trim().split(/\s+/)
    verts.push([+x, +y, +z])
  } else if (l.startsWith('f ')) {
    const idx = l.trim().split(/\s+/).slice(1).map((t) => parseInt(t, 10) - 1)
    for (let i = 1; i + 1 < idx.length; i++) tris.push([idx[0], idx[i], idx[i + 1]])
  }
}
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const cross = (u, v) => [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]
const areas = new Float64Array(tris.length)
let total = 0
for (let i = 0; i < tris.length; i++) {
  const [a, b, c] = tris[i].map((j) => verts[j])
  const cr = cross(sub(b, a), sub(c, a))
  total += areas[i] = 0.5 * Math.hypot(...cr)
}
for (let i = 1; i < areas.length; i++) areas[i] += areas[i - 1]

const W = 1000, H = 700
// window: z [-0.05, 0.07] horizontal, y [-0.16, -0.02] vertical (mouth zone)
const Z0 = -0.05, Z1 = 0.07, Y0 = -0.16, Y1 = -0.02
const img = Buffer.alloc(W * H * 3)
const N = 400000
for (let n = 0; n < N; n++) {
  const r = Math.random() * total
  let lo = 0, hi = areas.length - 1
  while (lo < hi) {
    const m = (lo + hi) >> 1
    if (areas[m] < r) lo = m + 1
    else hi = m
  }
  const [a, b, c] = tris[lo].map((j) => verts[j])
  const u = Math.random(), v = Math.random(), su = Math.sqrt(u)
  const w0 = 1 - su, w1 = su * (1 - v), w2 = su * v
  const x = a[0] * w0 + b[0] * w1 + c[0] * w2
  const y = a[1] * w0 + b[1] * w1 + c[1] * w2
  const z = a[2] * w0 + b[2] * w1 + c[2] * w2
  if (Math.abs(x) > 0.09) continue // central slab only
  if (z < Z0 || z > Z1 || y < Y0 || y > Y1) continue
  const px = Math.min(W - 1, ((z - Z0) / (Z1 - Z0) * W) | 0)
  const py = Math.min(H - 1, ((Y1 - y) / (Y1 - Y0) * H) | 0)
  const o = (py * W + px) * 3
  const add = Math.abs(x) < 0.03 ? 90 : 35 // brighter for the very centre
  img[o] = Math.min(255, img[o] + add)
  img[o + 1] = Math.min(255, img[o + 1] + add)
  img[o + 2] = Math.min(255, img[o + 2] + add)
}
await sharp(img, { raw: { width: W, height: H, channels: 3 } }).png().toFile('face-mouth-side.png')
console.log('face-mouth-side.png  (x axis: z from', Z0, 'to', Z1, '; y axis:', Y0, 'to', Y1, ')')
