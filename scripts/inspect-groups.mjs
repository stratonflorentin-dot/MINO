/**
 * Diagnostic 5: per-group bounding boxes in the OBJ. The slab may be its own
 * group (Group19 / Group5 appear rarely).
 *
 *   node scripts/inspect-groups.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const obj = fs.readFileSync(path.join(root, 'scripts', 'assets', 'LeePerrySmith.obj'), 'utf8')
const verts = []
const faces = [] // { idx:[..], group }
let group = '(none)'
for (const line of obj.split('\n')) {
  if (line.startsWith('v ')) {
    const [, x, y, z] = line.trim().split(/\s+/)
    verts.push([+x, +y, +z])
  } else if (line.startsWith('g ')) {
    group = line.trim().slice(2)
  } else if (line.startsWith('f ')) {
    const idx = line.trim().split(/\s+/).slice(1).map((t) => parseInt(t, 10) - 1)
    faces.push({ idx, group })
  }
}
// orient like the bake
const ext = [0, 1, 2].map((a) => {
  let mn = Infinity, mx = -Infinity
  for (const p of verts) {
    if (p[a] < mn) mn = p[a]
    if (p[a] > mx) mx = p[a]
  }
  return mx - mn
})
if (ext[2] > ext[1]) for (const p of verts) [p[1], p[2]] = [p[2], p[1]]

const stats = new Map()
for (const f of faces) {
  let s = stats.get(f.group)
  if (!s) {
    s = { n: 0, min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] }
    stats.set(f.group, s)
  }
  s.n++
  for (const vi of f.idx) {
    const p = verts[vi]
    for (let a = 0; a < 3; a++) {
      if (p[a] < s.min[a]) s.min[a] = p[a]
      if (p[a] > s.max[a]) s.max[a] = p[a]
    }
  }
}
const list = [...stats.entries()].sort((a, b) => b[1].n - a[1].n)
for (const [g, s] of list) {
  const f = (v) => v.toFixed(4)
  console.log(
    `${g.padEnd(10)} faces=${String(s.n).padStart(6)} x[${f(s.min[0])},${f(s.max[0])}] y[${f(s.min[1])},${f(s.max[1])}] z[${f(s.min[2])},${f(s.max[2])}]`,
  )
}
