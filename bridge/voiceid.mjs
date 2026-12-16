/**
 * Voice ID: MINO answers only its owner's voice — not the TV, a video, a
 * guest, or his own voice coming back through the speakers.
 *
 * Idea from OpenUltron (codewithNitish01/OpenUltron, Apache-2.0): enroll the
 * owner from three spoken sentences, keep the average speaker embedding as a
 * voiceprint, and compare every utterance against it. Model: WeSpeaker
 * ResNet34 trained on VoxCeleb (CC BY 4.0), run with onnxruntime-node. Input
 * is 80-band Kaldi-style log-mel filterbanks, computed here.
 *
 * Without the model or a voiceprint everyone is let through (feature off), and
 * any failure lets the clip through too: a broken model must never make MINO deaf.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs'
import { resolve } from 'node:path'

const DIR = resolve('.mino', 'voiceid')
const MODEL = resolve(DIR, 'voxceleb_resnet34_LM.onnx')
const PRINT = resolve(DIR, 'owner.json')
/** Owner usually scores 0.35-0.6 on the same mic; other voices about 0.1. */
// Same-voice clips tested at 0.77-0.86 and other voices at 0.09-0.34; a live
// room mic lowers the owner's score, so the line sits just above the strangers.
const THRESHOLD = Number(process.env.MINO_VOICE_ID_THRESHOLD) || 0.33
/** Shorter clips ("yes", "stop") cannot be judged — they are let through. */
const MIN_SECONDS = 0.8
const SR = 16000
export const ENROLL_CLIPS = 3

let session = null
let owner = (() => {
  try { return Float32Array.from(JSON.parse(readFileSync(PRINT, 'utf8')).print) } catch { return null }
})()

async function getSession() {
  if (session) return session
  const ort = await import('onnxruntime-node')
  session = { ort, s: await ort.InferenceSession.create(MODEL) }
  return session
}

// ---- Kaldi fbank -----------------------------------------------------------
const melOf = (f) => 1127 * Math.log(1 + f / 700)
const MEL_BANK = (() => {
  const lo = melOf(20), hi = melOf(SR / 2)
  const edges = Array.from({ length: 82 }, (_, i) => lo + ((hi - lo) * i) / 81)
  const bank = []
  for (let m = 0; m < 80; m++) {
    const row = new Float64Array(256)
    for (let k = 0; k < 256; k++) {
      const b = melOf((k * SR) / 512)
      const up = (b - edges[m]) / (edges[m + 1] - edges[m])
      const down = (edges[m + 2] - b) / (edges[m + 2] - edges[m + 1])
      row[k] = Math.max(0, Math.min(up, down))
    }
    bank.push(row)
  }
  return bank
})()
const WINDOW = Float64Array.from({ length: 400 }, (_, i) => (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / 399)) ** 0.85)

/** In-place radix-2 FFT of length 512. */
function fft(re, im) {
  const n = re.length
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]] }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < len / 2; k++) {
        const wr = Math.cos(ang * k), wi = Math.sin(ang * k)
        const a = i + k, b = a + len / 2
        const xr = re[b] * wr - im[b] * wi, xi = re[b] * wi + im[b] * wr
        re[b] = re[a] - xr; im[b] = im[a] - xi
        re[a] += xr; im[a] += xi
      }
    }
  }
}

/** (frames × 80) log-mel features, mean-normalised, like Kaldi/WeSpeaker. */
export function fbank(audio) {
  const n = 1 + Math.floor((audio.length - 400) / 160)
  const out = new Float32Array(n * 80)
  const re = new Float64Array(512), im = new Float64Array(512)
  const mean = new Float64Array(80)
  for (let f = 0; f < n; f++) {
    let dc = 0
    for (let i = 0; i < 400; i++) dc += audio[f * 160 + i] * 32768
    dc /= 400
    const frame = new Float64Array(400)
    for (let i = 0; i < 400; i++) frame[i] = audio[f * 160 + i] * 32768 - dc
    for (let i = 399; i > 0; i--) frame[i] -= 0.97 * frame[i - 1]
    frame[0] *= 0.03
    re.fill(0); im.fill(0)
    for (let i = 0; i < 400; i++) re[i] = frame[i] * WINDOW[i]
    fft(re, im)
    for (let m = 0; m < 80; m++) {
      const row = MEL_BANK[m]
      let e = 0
      for (let k = 0; k < 256; k++) if (row[k]) e += row[k] * (re[k] * re[k] + im[k] * im[k])
      const v = Math.log(Math.max(e, 1.19e-7))
      out[f * 80 + m] = v
      mean[m] += v
    }
  }
  for (let m = 0; m < 80; m++) mean[m] /= n
  for (let f = 0; f < n; f++) for (let m = 0; m < 80; m++) out[f * 80 + m] -= mean[m]
  return { data: out, frames: n }
}

function unit(v) {
  let s = 0
  for (const x of v) s += x * x
  s = Math.sqrt(s) || 1
  return Float32Array.from(v, (x) => x / s)
}

/** Unit-length 256-number voiceprint of one 16 kHz clip. */
export async function embed(audio) {
  const { ort, s } = await getSession()
  const { data, frames } = fbank(audio)
  const res = await s.run({ feats: new ort.Tensor('float32', data, [1, frames, 80]) })
  return unit(res[s.outputNames[0]].data)
}

export const modelReady = () => existsSync(MODEL)
export const voiceIdActive = () => modelReady() && owner !== null

/** Enrollment in progress: clips collected so far, or null. */
let enrolling = null
export const enrollState = () => (enrolling ? { have: enrolling.length, need: ENROLL_CLIPS } : null)
export function startEnroll() { enrolling = [] }
export function cancelEnroll() { enrolling = null }

export function forgetVoice() {
  const had = owner !== null
  owner = null
  try { unlinkSync(PRINT) } catch {}
  return had
}

/**
 * Judge one utterance. Returns { owner: true|false|null, score?, enrolled? }:
 * null means "can't judge, let it through".
 */
export async function checkClip(audio) {
  if (!modelReady() || audio.length < MIN_SECONDS * SR) return { owner: null }
  try {
    if (enrolling) {
      enrolling.push(await embed(audio))
      if (enrolling.length >= ENROLL_CLIPS) {
        const mean = new Float32Array(enrolling[0].length)
        for (const e of enrolling) for (let i = 0; i < mean.length; i++) mean[i] += e[i] / enrolling.length
        owner = unit(mean)
        mkdirSync(DIR, { recursive: true })
        writeFileSync(PRINT, JSON.stringify({ at: Date.now(), print: Array.from(owner) }))
        enrolling = null
        console.log('[mino] voice ID: owner voice learned')
        return { owner: null, enrolled: 'done' }
      }
      return { owner: null, enrolled: enrolling.length }
    }
    if (!owner) return { owner: null }
    const e = await embed(audio)
    let score = 0
    for (let i = 0; i < e.length; i++) score += e[i] * owner[i]
    const verdict = { owner: score >= THRESHOLD, score: Math.round(score * 100) / 100 }
    console.log(`[mino] voice ID score ${verdict.score} — ${verdict.owner ? 'owner' : 'not the owner, ignored'}`)
    return verdict
  } catch (err) {
    console.warn(`[mino] voice ID failed (${err?.message ?? err}) — letting the clip through`)
    return { owner: null }
  }
}
