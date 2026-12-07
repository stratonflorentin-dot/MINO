/**
 * Diagnostic: why does the beard/mouth slab survive the bake filter?
 *
 * Works directly on the OBJ vertices (denser ground truth than the sampled
 * candidates). Groups vertices in a generous mouth/jaw box into (x, y)
 * columns, finds the distinct z-layers per column, and prints an ASCII map
 * of layer counts plus the z statistics — so we can see exactly where the
 * floating shell lives and how far it sits from the skin.
 *
 *   node scripts/inspect-beard.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const obj = fs.readFileSync(path.join(root, 'scripts', 'assets', 'LeePerrySmith.obj'), 'utf8')

const verts = []
for (const line of obj.split('\n')) {
  if (line.startsWith('v ')) {
    const [, x, y, z] = line.trim().split(/\s+/)
    verts.push([+x, +y, +z])
  }
}
// Same orientation step as the bake.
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

const CELL = 0.004
// Generous search box around mouth/jaw (raw coords, after orientation).
const BOX = [-0.12, 0.12, -0.20, -0.02]
const GAP = 0.0025

const cols = new Map()
for (const [x, y, z] of verts) {
  if (x < BOX[0] || x > BOX[1] || y < BOX[2] || y > BOX[3]) continue
  const key = `${Math.floor(x / CELL)}:${Math.floor(y / CELL)}`
  let col = cols.get(key)
  if (!col) cols.set(key, (col = []))
  col.push(z)
}

// Layer analysis per column.
const layersByCol = new Map()
let zMin = Infinity, zMax = -Infinity
for (const [key, zs] of cols) {
  zs.sort((a, b) => b - a)
  const layers = [[zs[0]]]
  for (let i = 1; i < zs.length; i++) {
    const top = layers[layers.length - 1]
    if (top[top.length - 1] - zs[i] > GAP) layers.push([zs[i]])
    else top.push(zs[i])
  }
  layersByCol.set(
    key,
    layers.map((l) => ({ top: l[0], bottom: l[l.length - 1], n: l.length })),
  )
  zMin = Math.min(zMin, zs[zs.length - 1])
  zMax = Math.max(zMax, zs[0])
}

// ASCII map: rows = y (top first), cols = x. Char = number of layers.
const xs = [...new Set([...cols.keys()].map((k) => Number(k.split(':')[0])))].sort((a, b) => a - b)
const ys = [...new Set([...cols.keys()].map((k) => Number(k.split(':')[1])))].sort((a, b) => b - a)
console.log(`columns: ${cols.size}, z range in box: ${zMin.toFixed(4)} .. ${zMax.toFixed(4)}`)
console.log(`x cells ${xs[0]}..${xs[xs.length - 1]} (x ${(xs[0] * CELL).toFixed(3)}..${((xs[xs.length - 1] + 1) * CELL).toFixed(3)})`)
console.log(`y cells ${ys[ys.length - 1]}..${ys[0]} (y ${(ys[ys.length - 1] * CELL).toFixed(3)}..${((ys[0] + 1) * CELL).toFixed(3)})`)
console.log('layer-count map (. = 1 layer, 2/3 = layers, # = 4+):')
for (const cy of ys) {
  let row = ''
  for (const cx of xs) {
    const l = layersByCol.get(`${cx}:${cy}`)
    if (!l) row += ' '
    else if (l.length === 1) row += '.'
    else if (l.length >= 4) row += '#'
    else row += String(l.length)
  }
  console.log(`y=${((cy + 0.5) * CELL).toFixed(3)} ${row}`)
}

// For multi-layer columns: gap stats between front shell and next layer.
const gaps = []
for (const l of layersByCol.values()) {
  if (l.length >= 2) gaps.push({ gap: l[0].bottom - l[1].top, shell: l[0], next: l[1] })
}
gaps.sort((a, b) => a.gap - b.gap)
console.log(`\nmulti-layer columns: ${gaps.length}`)
if (gaps.length) {
  const q = (p) => gaps[Math.floor(p * (gaps.length - 1))]
  console.log(`gap percentiles: p10=${q(0.1).gap.toFixed(4)} p50=${q(0.5).gap.toFixed(4)} p90=${q(0.9).gap.toFixed(4)} max=${gaps[gaps.length - 1].gap.toFixed(4)}`)
  const thick = gaps.map((g) => g.shell.top - g.shell.bottom).sort((a, b) => a - b)
  console.log(`shell thickness: p10=${thick[Math.floor(0.1 * (thick.length - 1))].toFixed(4)} p50=${thick[Math.floor(0.5 * (thick.length - 1))].toFixed(4)} p90=${thick[Math.floor(0.9 * (thick.length - 1))].toFixed(4)} max=${thick[thick.length - 1].toFixed(4)}`)
  console.log('\nwidest-gap columns (front shell top/bottom, gap, next layer top):')
  for (const g of gaps.slice(-12)) {
    console.log(`  shell ${g.shell.top.toFixed(4)}..${g.shell.bottom.toFixed(4)} (n=${g.shell.n})  gap ${g.gap.toFixed(4)}  next ${g.next.top.toFixed(4)}`)
  }
}
