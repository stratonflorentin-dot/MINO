// Diagnostic 2: zoomed ASCII renders of the face region to bound the artifacts.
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
const triArea = []
for (let i = 0; i < tris.length; i++) {
  const [a, b, c] = tris[i].map((j) => verts[j])
  const cr = cross(sub(b, a), sub(c, a))
  total += areas[i] = 0.5 * Math.hypot(...cr)
  triArea.push(areas[i])
}
for (let i = 1; i < areas.length; i++) areas[i] += areas[i - 1]

// Zoom window in raw coords (face front): x [-0.16, 0.16], y [-0.14, 0.10]
const X0 = -0.16, X1 = 0.16, Y0 = -0.14, Y1 = 0.1
const R = 42, C = 72

// Per-cell: smallest triangle area centroid falls in, and min z.
const minA = Array.from({ length: R }, () => new Float64Array(C).fill(9e9))
const zmin = Array.from({ length: R }, () => new Float64Array(C).fill(9e9))
let zlo = 9e9, zhi = -9e9
for (let i = 0; i < tris.length; i++) {
  const [a, b, c] = tris[i].map((j) => verts[j])
  const cx = (a[0] + b[0] + c[0]) / 3
  const cy = (a[1] + b[1] + c[1]) / 3
  const cz = Math.min(a[2], b[2], c[2])
  if (cx < X0 || cx > X1 || cy < Y0 || cy > Y1) continue
  const r = Math.min(R - 1, ((Y1 - cy) / (Y1 - Y0) * R) | 0)
  const c2 = Math.min(C - 1, ((cx - X0) / (X1 - X0) * C) | 0)
  if (triArea[i] < minA[r][c2]) minA[r][c2] = triArea[i]
  if (cz < zmin[r][c2]) zmin[r][c2] = cz
  if (cz < zlo) zlo = cz
  if (cz > zhi) zhi = cz
}
const shades = ' .:-=+*#%@'
console.log('MIN TRIANGLE AREA per cell (@ = tiniest triangles = artifact ridges):')
let amax = 0
for (const row of minA) for (const a of row) if (a < 9e8 && a > amax) amax = a
for (const row of minA) {
  console.log([...row].map((a) => (a > 9e8 ? ' ' : shades[9 - Math.min(9, (a / amax) * 10 | 0)])).join(''))
}
console.log('\nMIN Z per cell (@ = closest to viewer):')
for (const row of zmin) {
  console.log([...row].map((z) => (z > 9e8 ? ' ' : shades[Math.min(9, (((zhi - z) / (zhi - zlo)) * 10) | 0)])).join(''))
}

// Raw bounds of the tight-triangle clusters: print candidate triangle stats
const small = []
for (let i = 0; i < tris.length; i++) {
  if (triArea[i] < amax * 0.02) {
    const [a, b, c] = tris[i].map((j) => verts[j])
    small.push([(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3])
  }
}
console.log('\ntiny triangles (<2% max area):', small.length)
if (small.length) {
  const mm = (k) => [Math.min(...small.map((p) => p[k])), Math.max(...small.map((p) => p[k]))]
  console.log('x range', mm(0).map((n) => n.toFixed(3)).join(' .. '))
  console.log('y range', mm(1).map((n) => n.toFixed(3)).join(' .. '))
  console.log('z range', mm(2).map((n) => n.toFixed(3)).join(' .. '))
}
