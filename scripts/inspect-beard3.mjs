/**
 * Diagnostic 3b: like inspect-beard3, but samples the triangle SURFACES
 * (same area-weighted sampler as the bake) so the pictures are dense.
 * Front layer of each column = red, layers behind = white.
 *
 *   node scripts/inspect-beard3.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const obj = fs.readFileSync(path.join(root, 'scripts', 'assets', 'LeePerrySmith.obj'), 'utf8')
const verts = []
const tris = []
for (const line of obj.split('\n')) {
  if (line.startsWith('v ')) {
    const [, x, y, z] = line.trim().split(/\s+/)
    verts.push([+x, +y, +z])
  } else if (line.startsWith('f ')) {
    const idx = line.trim().split(/\s+/).slice(1).map((t) => parseInt(t, 10) - 1)
    for (let i = 1; i + 1 < idx.length; i++) tris.push([idx[0], idx[i], idx[i + 1]])
  }
}
function extents(v) {
  const min = [Infinity, Infinity, Infinity]
  const max = [-Infinity, -Infinity, -Infinity]
  for (const p of v) for (let a = 0; a < 3; a++) {
    if (p[a] < min[a]) min[a] = p[a]
    if (p[a] > max[a]) max[a] = p[a]
  }
  return max.map((m, a) => m - min[a])
}
let e = extents(verts)
if (e[2] > e[1]) for (const p of verts) [p[1], p[2]] = [p[2], p[1]]

const areas = new Float64Array(tris.length)
let total = 0
for (let i = 0; i < tris.length; i++) {
  const [a, b, c] = tris[i].map((j) => verts[j])
  const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2]
  const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2]
  const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx
  total += areas[i] = 0.5 * Math.hypot(cx, cy, cz)
}
for (let i = 1; i < areas.length; i++) areas[i] += areas[i - 1]
function sample() {
  const r = Math.random() * total
  let lo = 0, hi = areas.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (areas[mid] < r) lo = mid + 1
    else hi = mid
  }
  const [a, b, c] = tris[lo].map((j) => verts[j])
  const u = Math.random(), v = Math.random(), su = Math.sqrt(u)
  const w0 = 1 - su, w1 = su * (1 - v), w2 = su * v
  return [a[0] * w0 + b[0] * w1 + c[0] * w2, a[1] * w0 + b[1] * w1 + c[1] * w2, a[2] * w0 + b[2] * w1 + c[2] * w2]
}

const CELL = 0.004
const GAP = 0.0025
const BOX = [-0.09, 0.09, -0.14, -0.01]

// Sample a dense cloud in/around the box.
const pts = []
while (pts.length < 400_000) {
  const p = sample()
  if (p[0] < BOX[0] - 0.02 || p[0] > BOX[1] + 0.02 || p[1] < BOX[2] - 0.02 || p[1] > BOX[3] + 0.02) continue
  pts.push(p)
}

// Column classification (same logic as the bake's shell test).
const cols = new Map()
for (let i = 0; i < pts.length; i++) {
  const [x, y] = pts[i]
  if (x < BOX[0] || x > BOX[1] || y < BOX[2] || y > BOX[3]) continue
  const key = `${Math.floor(x / CELL)}:${Math.floor(y / CELL)}`
  let col = cols.get(key)
  if (!col) cols.set(key, (col = []))
  col.push(i)
}
const frontIdx = new Set()
for (const col of cols.values()) {
  if (col.length < 6) continue
  const order = [...col].sort((a, b) => pts[b][2] - pts[a][2])
  let end = 1
  for (let i = 1; i < order.length; i++) {
    if (pts[order[i - 1]][2] - pts[order[i]][2] > GAP) break
    end = i + 1
  }
  if (end >= order.length) continue // single layer
  const gap = pts[order[end - 1]][2] - pts[order[end]][2]
  if (gap > 0.05) continue // edge column / nothing near behind
  for (let i = 0; i < end; i++) frontIdx.add(order[i])
}

const W = 1000, H = 1000
async function render(name, project) {
  const px = Buffer.alloc(W * H * 3)
  const plot = (u, v, r, g, b) => {
    const x = Math.round(u * (W - 1))
    const y = Math.round((1 - v) * (H - 1))
    if (x < 0 || x >= W || y < 0 || y >= H) return
    const o = (y * W + x) * 3
    px[o] = Math.min(255, px[o] + r)
    px[o + 1] = Math.min(255, px[o + 1] + g)
    px[o + 2] = Math.min(255, px[o + 2] + b)
  }
  for (let i = 0; i < pts.length; i++) {
    const [u, v] = project(pts[i][0], pts[i][1], pts[i][2])
    if (frontIdx.has(i)) plot(u, v, 255, 20, 20)
    else plot(u, v, 70, 70, 70)
  }
  await sharp(px, { raw: { width: W, height: H, channels: 3 } }).png().toFile(path.join(root, name))
  console.log(name)
}
const Z0 = -0.1, Z1 = 0.07, Y0 = -0.15, Y1 = 0.0, X0 = -0.1, X1 = 0.1
await render('beard-side.png', (x, y, z) => [(z - Z0) / (Z1 - Z0), (y - Y0) / (Y1 - Y0)])
await render('beard-front.png', (x, y) => [(x - X0) / (X1 - X0), (y - Y0) / (Y1 - Y0)])
console.log(`front-layer points: ${frontIdx.size} / ${pts.length}`)
