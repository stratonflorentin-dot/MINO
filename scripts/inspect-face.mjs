// Diagnostic: ASCII depth renders of the head scan to locate the frame artifacts.
import fs from 'node:fs'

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
const pts = []
for (let n = 0; n < 200000; n++) {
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
  pts.push([a[0] * w0 + b[0] * w1 + c[0] * w2, a[1] * w0 + b[1] * w1 + c[1] * w2, a[2] * w0 + b[2] * w1 + c[2] * w2])
}

let xmin = 9e9, xmax = -9e9, ymin = 9e9, ymax = -9e9
for (const p of pts) {
  if (p[0] < xmin) xmin = p[0]
  if (p[0] > xmax) xmax = p[0]
  if (p[1] < ymin) ymin = p[1]
  if (p[1] > ymax) ymax = p[1]
}
const R = 36, C = 64
const zmin = Array.from({ length: R }, () => new Float64Array(C).fill(9e9))
const dens = Array.from({ length: R }, () => new Float64Array(C))
for (const p of pts) {
  const r = Math.min(R - 1, ((ymax - p[1]) / (ymax - ymin) * R) | 0)
  const c = Math.min(C - 1, ((p[0] - xmin) / (xmax - xmin) * C) | 0)
  if (p[2] < zmin[r][c]) zmin[r][c] = p[2]
  dens[r][c]++
}
let zlo = 9e9, zhi = -9e9
for (const row of zmin) for (const z of row) {
  if (z < 9e8) { if (z < zlo) zlo = z; if (z > zhi) zhi = z }
}
const shades = ' .:-=+*#%@'
console.log('DEPTH (front = -z, @ = closest to viewer):')
for (const row of zmin) {
  console.log([...row].map((z) => (z > 9e8 ? ' ' : shades[Math.min(9, (((zhi - z) / (zhi - zlo)) * 10) | 0)])).join(''))
}
console.log('\nDENSITY (@ = most points):')
let dmax = 0
for (const row of dens) for (const d of row) if (d > dmax) dmax = d
for (const row of dens) {
  console.log([...row].map((d) => shades[Math.min(9, (d / dmax) * 10 | 0)]).join(''))
}
