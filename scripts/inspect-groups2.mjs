/**
 * Diagnostic 6: render each OBJ group in its own colour (side + front) so we
 * can point at the slab's group.
 *
 *   node scripts/inspect-groups2.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const obj = fs.readFileSync(path.join(root, 'scripts', 'assets', 'LeePerrySmith.obj'), 'utf8')
const verts = []
const tris = [] // {v:[a,b,c], group}
let group = '(none)'
for (const line of obj.split('\n')) {
  if (line.startsWith('v ')) {
    const [, x, y, z] = line.trim().split(/\s+/)
    verts.push([+x, +y, +z])
  } else if (line.startsWith('g ')) {
    group = line.trim().slice(2)
  } else if (line.startsWith('f ')) {
    const idx = line.trim().split(/\s+/).slice(1).map((t) => parseInt(t, 10) - 1)
    for (let i = 1; i + 1 < idx.length; i++) tris.push({ v: [idx[0], idx[i], idx[i + 1]], group })
  }
}
const ext = [0, 1, 2].map((a) => {
  let mn = Infinity, mx = -Infinity
  for (const p of verts) {
    if (p[a] < mn) mn = p[a]
    if (p[a] > mx) mx = p[a]
  }
  return mx - mn
})
if (ext[2] > ext[1]) for (const p of verts) [p[1], p[2]] = [p[2], p[1]]

const COLORS = {
  Group14: [255, 40, 40], // red — slab candidate
  Group24: [40, 255, 40], // green — nose tip candidate
  Group26: [40, 180, 255], // blue — lip candidate
  Group28: [255, 200, 40], // yellow — lip candidate
  Group39: [255, 40, 255], // magenta
  Group35: [40, 255, 255], // cyan
  Group33: [150, 80, 255], // purple
}

// sample points per triangle, keep group tag
function sampleTri(t) {
  const [a, b, c] = t.v.map((j) => verts[j])
  const u = Math.random(), v = Math.random(), su = Math.sqrt(u)
  const w0 = 1 - su, w1 = su * (1 - v), w2 = su * v
  return [a[0] * w0 + b[0] * w1 + c[0] * w2, a[1] * w0 + b[1] * w1 + c[1] * w2, a[2] * w0 + b[2] * w1 + c[2] * w2]
}
const pts = [] // {p, group}
for (const t of tris) {
  const [a, b, c] = t.v.map((j) => verts[j])
  const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2]
  const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2]
  const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx
  const area = 0.5 * Math.hypot(cx, cy, cz)
  const n = Math.max(1, Math.round(area * 90000))
  for (let i = 0; i < n; i++) pts.push({ p: sampleTri(t), group: t.group })
}

const W = 1000, H = 1000
async function render(name, project, bounds) {
  const [u0, u1, v0, v1] = bounds
  const px = Buffer.alloc(W * H * 3)
  const plot = (u, v, r, g, b) => {
    const x = Math.round(((u - u0) / (u1 - u0)) * (W - 1))
    const y = Math.round((1 - (v - v0) / (v1 - v0)) * (H - 1))
    if (x < 0 || x >= W || y < 0 || y >= H) return
    const o = (y * W + x) * 3
    px[o] = Math.min(255, px[o] + r)
    px[o + 1] = Math.min(255, px[o + 1] + g)
    px[o + 2] = Math.min(255, px[o + 2] + b)
  }
  for (const { p, group } of pts) {
    const c = COLORS[group] ?? [45, 45, 45]
    const [u, v] = project(p[0], p[1], p[2])
    plot(u, v, c[0], c[1], c[2])
  }
  await sharp(px, { raw: { width: W, height: H, channels: 3 } }).png().toFile(path.join(root, name))
  console.log(name)
}
await render('groups-side.png', (x, y, z) => [z, y], [-0.24, 0.07, -0.32, 0.13])
await render('groups-front.png', (x, y) => [x, y], [-0.24, 0.24, -0.32, 0.13])
