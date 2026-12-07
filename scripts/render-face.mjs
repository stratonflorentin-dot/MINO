// Renders the baked point cloud to PNGs (front + side) via sharp, for
// locating the eye/mouth frame artifacts precisely.
import fs from 'node:fs'
import sharp from 'sharp'

const f = new Float32Array(fs.readFileSync('public/face-points.bin').buffer)
const n = f.length / 3

const W = 900, H = 900

async function render(getUV, getC, file) {
  const img = Buffer.alloc(W * H * 3)
  let u0 = 9e9, u1 = -9e9, v0 = 9e9, v1 = -9e9, c0 = 9e9, c1 = -9e9
  for (let i = 0; i < n; i++) {
    const [u, v] = getUV(f[i * 3], f[i * 3 + 1], f[i * 3 + 2])
    const c = getC(f[i * 3], f[i * 3 + 1], f[i * 3 + 2])
    if (u < u0) u0 = u
    if (u > u1) u1 = u
    if (v < v0) v0 = v
    if (v > v1) v1 = v
    if (c < c0) c0 = c
    if (c > c1) c1 = c
  }
  for (let i = 0; i < n; i++) {
    const [u, v] = getUV(f[i * 3], f[i * 3 + 1], f[i * 3 + 2])
    const c = (getC(f[i * 3], f[i * 3 + 1], f[i * 3 + 2]) - c0) / (c1 - c0)
    const x = Math.min(W - 1, ((u - u0) / (u1 - u0) * W) | 0)
    const y = Math.min(H - 1, ((v1 - v) / (v1 - v0) * H) | 0)
    const o = (y * W + x) * 3
    // turbo-ish: dark blue -> cyan -> white
    img[o] = Math.min(255, img[o] + 40 + c * 215)
    img[o + 1] = Math.min(255, img[o + 1] + 30 + c * 180)
    img[o + 2] = Math.min(255, img[o + 2] + 60 + c * 120)
  }
  await sharp(img, { raw: { width: W, height: H, channels: 3 } }).png().toFile(file)
  console.log(file)
}

await render((x, y) => [x, y], (x, y, z) => z, 'face-front.png')
await render((x, y, z) => [z, y], (x) => x, 'face-side.png')
