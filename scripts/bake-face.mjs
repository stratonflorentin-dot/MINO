/**
 * Bakes the particle bust for MINO's face: samples the Lee Perry-Smith head
 * scan into an even cloud of surface points and writes the raw positions the
 * scene uploads to the GPU once, at startup.
 *
 *   node scripts/bake-face.mjs
 *
 * Input:  scripts/assets/LeePerrySmith.obj   (already in the repo)
 * Output: public/face-points.bin             (Float32 xyz triplets)
 *
 * Source scan: "Infinite, 3D Head Scan" by Lee Perry-Smith,
 * Creative Commons Attribution 3.0 Unported — see
 * scripts/assets/LeePerrySmith_License.txt and public/face-points.CREDITS.txt.
 * The credit line ships next to the baked buffer deliberately: the licence
 * asks that the attribution travel with the work.
 *
 * The scan ships a few parts that read as glowing objects floating on the
 * face when the surface is drawn as particles. They are separate OBJ groups,
 * so they are excluded by group name before sampling (verified with
 * scripts/inspect-groups2.mjs — groups-side.png / groups-front.png):
 *
 *   Group33 — a capsule shell enclosing the mouth and jaw (the "slab")
 *   Group39 — the eyeball shells bulging out of the sockets (the "goggles")
 *   Group35 — more eyeball shell (lower rim of the same balls)
 *
 * Everything else is kept, including Group24 (nose tip), Group26/Group28
 * (lip seam) and Group14 (a thin band tracing the jawline — it sits right on
 * the skin and reads as jaw definition, not as a floating object).
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const COUNT = 320_000
/** World height of the bust in the scene's units; the old reactor ring spans ~3. */
const HEIGHT = 2.3
/**
 * The scan faces +Z already (verified with scripts/inspect-face*.mjs — nose
 * tip at z max). An automatic nose heuristic was tried and removed: the bust's
 * shoulders reach further back than the nose reaches forward, so any
 * "furthest point" test picks the wrong side.
 */
const FLIP_Z = false
/** OBJ groups excluded from sampling — see the header comment. */
const DROP_GROUPS = new Set(['Group33', 'Group39', 'Group35'])

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const obj = fs.readFileSync(path.join(root, 'scripts', 'assets', 'LeePerrySmith.obj'), 'utf8')

// -- parse (v, g and f only; the scan's uvs and normals are not baked) --------
const verts = []
const tris = []
let group = '(none)'
let droppedTris = 0
for (const line of obj.split('\n')) {
  if (line.startsWith('v ')) {
    const [, x, y, z] = line.trim().split(/\s+/)
    verts.push([+x, +y, +z])
  } else if (line.startsWith('g ')) {
    group = line.trim().slice(2)
  } else if (line.startsWith('f ')) {
    if (DROP_GROUPS.has(group)) {
      droppedTris++
      continue
    }
    // f v/vt/vn … — triangulate the polygon as a fan; index is 1-based.
    const idx = line.trim().split(/\s+/).slice(1).map((t) => parseInt(t, 10) - 1)
    for (let i = 1; i + 1 < idx.length; i++) tris.push([idx[0], idx[i], idx[i + 1]])
  }
}
if (!verts.length || !tris.length) throw new Error('no geometry parsed')

// -- orient: tallest extent becomes Y ------------------------------------------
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
if (e[2] > e[1]) {
  for (const p of verts) [p[1], p[2]] = [p[2], p[1]]
  e = extents(verts)
}
if (FLIP_Z) for (const p of verts) p[2] = -p[2]

// -- area-weighted surface sampling -------------------------------------------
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
  const u = Math.random()
  const v = Math.random()
  const su = Math.sqrt(u)
  const w0 = 1 - su, w1 = su * (1 - v), w2 = su * v
  return [
    a[0] * w0 + b[0] * w1 + c[0] * w2,
    a[1] * w0 + b[1] * w1 + c[1] * w2,
    a[2] * w0 + b[2] * w1 + c[2] * w2,
  ]
}

const keep = []
for (let n = 0; n < COUNT; n++) keep.push(sample())

// -- normalise: centred, HEIGHT tall, vertical centre on the origin ----------
e = extents(keep)
const s = HEIGHT / e[1]
{
  const min = [Infinity, Infinity, Infinity]
  const max = [-Infinity, -Infinity, -Infinity]
  for (const p of keep) for (let a = 0; a < 3; a++) {
    if (p[a] < min[a]) min[a] = p[a]
    if (p[a] > max[a]) max[a] = p[a]
  }
  const cx = (min[0] + max[0]) / 2
  const cy = (min[1] + max[1]) / 2
  const cz = (min[2] + max[2]) / 2
  for (const p of keep) {
    p[0] = (p[0] - cx) * s
    p[1] = (p[1] - cy) * s
    p[2] = (p[2] - cz) * s
  }
}

const out = new Float32Array(keep.length * 3)
for (let i = 0; i < keep.length; i++) out.set(keep[i], i * 3)

const bin = path.join(root, 'public', 'face-points.bin')
fs.writeFileSync(bin, Buffer.from(out.buffer))
console.log(
  `${keep.length} points (${droppedTris} artifact triangles excluded) -> ${path.relative(root, bin)} (${(out.byteLength / 1e6).toFixed(2)} MB)`,
)
