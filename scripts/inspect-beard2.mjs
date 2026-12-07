/**
 * Diagnostic 2: dump the actual z-layer structure of mouth-region columns.
 * For a few representative y rows, prints every column's layers so we can
 * tell beard-shell columns ([beard, skin]) apart from lip columns
 * ([lips, mouth interior]) that must keep their front layer.
 *
 *   node scripts/inspect-beard2.mjs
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
const GAP = 0.0025
const cols = new Map()
for (const [x, y, z] of verts) {
  if (Math.abs(x) > 0.07 || y < -0.13 || y > -0.015) continue
  const key = `${Math.floor(x / CELL)}:${Math.floor(y / CELL)}`
  let col = cols.get(key)
  if (!col) cols.set(key, (col = []))
  col.push(z)
}

const layersOf = (zs) => {
  zs.sort((a, b) => b - a)
  const layers = [[zs[0]]]
  for (let i = 1; i < zs.length; i++) {
    const top = layers[layers.length - 1]
    if (top[top.length - 1] - zs[i] > GAP) layers.push([zs[i]])
    else top.push(zs[i])
  }
  return layers.map((l) => ({ top: l[0], bottom: l[l.length - 1], n: l.length }))
}

for (const rowY of [-0.026, -0.034, -0.042, -0.050, -0.058, -0.066, -0.074, -0.082, -0.090, -0.098]) {
  const cy = Math.floor(rowY / CELL)
  console.log(`--- y ≈ ${rowY} (cell ${cy}) ---`)
  for (let cx = -8; cx <= 8; cx++) {
    const col = cols.get(`${cx}:${cy}`)
    if (!col || col.length < 4) continue
    const layers = layersOf(col)
    if (layers.length < 2) continue
    const desc = layers
      .map((l) => `${l.top.toFixed(4)}..${l.bottom.toFixed(4)}(${l.n})`)
      .join('  |  ')
    console.log(`  x=${((cx + 0.5) * CELL).toFixed(3)}: ${desc}`)
  }
}
