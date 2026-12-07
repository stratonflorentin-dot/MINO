/**
 * Turns Natural Earth's land outlines into the dot cloud the wallpaper globe
 * draws: an even Fibonacci lattice over the sphere, keeping only the points
 * that fall on land.
 *
 *   node scripts/make-globe-dots.mjs path/to/ne_110m_land.geojson
 *
 * Source data: https://github.com/nvkelso/natural-earth-vector (public domain).
 * Output: desktop/wallpaper/land-dots.json, [[lat, lon], ...] to 1 decimal.
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const input = process.argv[2]
if (!input) throw new Error('usage: node scripts/make-globe-dots.mjs ne_110m_land.geojson')
const out = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'desktop', 'wallpaper', 'land-dots.json')
const SAMPLES = 16000

const geo = JSON.parse(readFileSync(input, 'utf8'))
const polygons = []
for (const f of geo.features ?? []) {
  const g = f.geometry
  if (!g) continue
  if (g.type === 'Polygon') polygons.push(g.coordinates)
  if (g.type === 'MultiPolygon') polygons.push(...g.coordinates)
}
// Bounding boxes first, so most points skip the ring test entirely.
const indexed = polygons.map((rings) => {
  let minX = 180, maxX = -180, minY = 90, maxY = -90
  for (const [x, y] of rings[0]) {
    minX = Math.min(minX, x); maxX = Math.max(maxX, x)
    minY = Math.min(minY, y); maxY = Math.max(maxY, y)
  }
  return { rings, minX, maxX, minY, maxY }
})

function inRing(x, y, ring) {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]
    const [xj, yj] = ring[j]
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}
const onLand = (lon, lat) =>
  indexed.some((p) =>
    lon >= p.minX && lon <= p.maxX && lat >= p.minY && lat <= p.maxY &&
    inRing(lon, lat, p.rings[0]) && !p.rings.slice(1).some((hole) => inRing(lon, lat, hole)),
  )

const dots = []
const golden = Math.PI * (3 - Math.sqrt(5))
for (let i = 0; i < SAMPLES; i++) {
  const y = 1 - (i / (SAMPLES - 1)) * 2
  const lat = (Math.asin(y) * 180) / Math.PI
  const lon = ((((i * golden * 180) / Math.PI) % 360) + 360) % 360 - 180
  if (onLand(lon, lat)) dots.push([Math.round(lat * 10) / 10, Math.round(lon * 10) / 10])
}
writeFileSync(out, JSON.stringify(dots))
console.log(`${dots.length} land dots of ${SAMPLES} samples -> ${out}`)
