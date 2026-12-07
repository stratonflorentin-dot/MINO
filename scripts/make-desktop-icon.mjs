/**
 * Draws MINO's arc-reactor icon and writes it as desktop/icon.png and
 * desktop/icon.ico.
 *
 * The desktop shell needs a raster icon for its window, its tray entry and the
 * desktop shortcut, and the project only has an SVG favicon, which none of
 * those accept. Rather than commit a binary nobody can regenerate, this paints
 * one from geometry with nothing but Node: rings and spokes rasterised with
 * soft edges, encoded as PNG with zlib, and wrapped in an ICO container (which
 * may hold a PNG as-is since Windows Vista).
 */

import { deflateSync } from 'node:zlib'
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const SIZE = 256
const out = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'desktop')

function paint(size) {
  const px = Buffer.alloc(size * size * 4)
  const c = size / 2
  const s = size / 256
  // Each layer: [inner radius, outer radius, r, g, b, alpha]
  const rings = [
    [0, 30, 214, 249, 255, 1],
    [30, 46, 89, 220, 255, 0.85],
    [62, 72, 57, 201, 239, 1],
    [96, 104, 25, 132, 164, 1],
    [112, 122, 57, 201, 239, 0.9],
  ]
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x + 0.5 - c
      const dy = y + 0.5 - c
      const d = Math.hypot(dx, dy) / s
      const a = Math.atan2(dy, dx)
      let r = 1, g = 6, b = 12, alpha = d < 126 ? 1 : Math.max(0, 128 - d) / 2
      for (const [ri, ro, cr, cg, cb, ca] of rings) {
        const cover = Math.max(0, Math.min(1, d - ri + 0.5, ro - d + 0.5)) * ca
        r += (cr - r) * cover
        g += (cg - g) * cover
        b += (cb - b) * cover
      }
      // Ten spokes across the middle band, the reactor's coils.
      const spoke = Math.abs(((a / (Math.PI * 2)) * 10 + 10) % 1 - 0.5)
      if (d > 74 && d < 94 && spoke > 0.38) {
        const cover = Math.min(1, (spoke - 0.38) * 20)
        r += (120 - r) * cover
        g += (230 - g) * cover
        b += (255 - b) * cover
      }
      const i = (y * size + x) * 4
      px[i] = r
      px[i + 1] = g
      px[i + 2] = b
      px[i + 3] = Math.round(alpha * 255)
    }
  }
  return px
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
function crc32(buf) {
  let c = 0xffffffff
  for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}
function png(size, rgba) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  const raw = Buffer.alloc(size * (size * 4 + 1))
  for (let y = 0; y < size; y++) rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}
function ico(images) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(images.length, 4)
  let offset = 6 + 16 * images.length
  const entries = images.map(({ size, data }) => {
    const e = Buffer.alloc(16)
    e[0] = size >= 256 ? 0 : size
    e[1] = size >= 256 ? 0 : size
    e.writeUInt16LE(1, 4)
    e.writeUInt16LE(32, 6)
    e.writeUInt32LE(data.length, 8)
    e.writeUInt32LE(offset, 12)
    offset += data.length
    return e
  })
  return Buffer.concat([header, ...entries, ...images.map((i) => i.data)])
}

const sizes = [16, 32, 48, 256]
const images = sizes.map((size) => ({ size, data: png(size, paint(size)) }))
writeFileSync(path.join(out, 'icon.png'), png(SIZE, paint(SIZE)))
writeFileSync(path.join(out, 'tray.png'), images[1].data)
writeFileSync(path.join(out, 'icon.ico'), ico(images))
console.log(`wrote icon.png, tray.png and icon.ico to ${out}`)
