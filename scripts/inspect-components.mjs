/**
 * Diagnostic 4: connected components of the scan mesh. The floating slab is
 * likely a separate component — if so it can be excluded by triangle, no
 * fragile column heuristics.
 *
 *   node scripts/inspect-components.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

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
function extentsAll(v) {
  const min = [Infinity, Infinity, Infinity]
  const max = [-Infinity, -Infinity, -Infinity]
  for (const p of v) for (let a = 0; a < 3; a++) {
    if (p[a] < min[a]) min[a] = p[a]
    if (p[a] > max[a]) max[a] = p[a]
  }
  return { min, max }
}
let e = extentsAll(verts)
const ext = e.max.map((m, a) => m - e.min[a])
if (ext[2] > ext[1]) for (const p of verts) [p[1], p[2]] = [p[2], p[1]]

// Union-find over vertices via triangle edges.
const parent = new Int32Array(verts.length)
for (let i = 0; i < parent.length; i++) parent[i] = i
const find = (a) => {
  while (parent[a] !== a) {
    parent[a] = parent[parent[a]]
    a = parent[a]
  }
  return a
}
const union = (a, b) => {
  const ra = find(a), rb = find(b)
  if (ra !== rb) parent[ra] = rb
}
for (const [a, b, c] of tris) {
  union(a, b)
  union(a, c)
}

// Component stats.
const comps = new Map() // root -> { tris, min, max, verts:Set }
for (const [a, b, c] of tris) {
  const r = find(a)
  let comp = comps.get(r)
  if (!comp) {
    comp = { tris: 0, min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity], verts: new Set() }
    comps.set(r, comp)
  }
  comp.tris++
  for (const vi of [a, b, c]) {
    comp.verts.add(vi)
    const p = verts[vi]
    for (let ax = 0; ax < 3; ax++) {
      if (p[ax] < comp.min[ax]) comp.min[ax] = p[ax]
      if (p[ax] > comp.max[ax]) comp.max[ax] = p[ax]
    }
  }
}
const list = [...comps.values()].sort((a, b) => b.tris - a.tris)
console.log(`${comps.size} connected components`)
for (const c of list.slice(0, 20)) {
  const f = (v) => v.map((n) => n.toFixed(4)).join(',')
  console.log(
    `tris=${String(c.tris).padStart(6)} verts=${String(c.verts.size).padStart(6)} x[${f([c.min[0], c.max[0]])}] y[${f([c.min[1], c.max[1]])}] z[${f([c.min[2], c.max[2]])}]`,
  )
}
