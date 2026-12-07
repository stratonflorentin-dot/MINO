/**
 * A single shared microphone stream plus an analyser, so the reactor can pulse
 * with the user's voice. Opening the mic more than once causes Chrome to drop
 * the earlier stream, so everything that needs audio goes through here.
 */

let stream: MediaStream | null = null
let ctx: AudioContext | null = null
let analyser: AnalyserNode | null = null
let buf: Uint8Array | null = null

export async function getMic(): Promise<MediaStream> {
  if (stream) return stream
  stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  })
  return stream
}

/**
 * Let go of the microphone entirely — the mic switch's "off". The tracks are
 * stopped, not just muted, so the operating system's microphone indicator goes
 * out and nothing at all is captured. getMic() opens it fresh on the way back.
 */
export function releaseMic(): void {
  stream?.getTracks().forEach((t) => t.stop())
  stream = null
  void ctx?.close().catch(() => {})
  ctx = null
  analyser = null
  buf = null
}

export async function startAnalyser(): Promise<void> {
  if (analyser) return
  const s = await getMic()
  ctx = new AudioContext()
  const src = ctx.createMediaStreamSource(s)
  analyser = ctx.createAnalyser()
  analyser.fftSize = 512
  analyser.smoothingTimeConstant = 0.75
  src.connect(analyser)
  buf = new Uint8Array(analyser.frequencyBinCount)
}

const RECORDER_MIMES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/mp4',
]

function pickMime(): string {
  for (const m of RECORDER_MIMES) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m)) return m
  }
  return ''
}

/**
 * Record a fixed window of the room, as base64 plus its mime type.
 *
 * This is how a look hears as well as sees: the frame says who is there, the
 * audio says what was said while the camera was open. It records from the same
 * stream voice input already holds, so it asks for no new permission and opens
 * no second microphone — and it stops only the recorder, never the shared
 * stream, which the voice loop still needs afterwards.
 */
export async function recordSeconds(seconds: number): Promise<{ data: string; mimeType: string }> {
  if (typeof MediaRecorder === 'undefined') throw new Error('this browser cannot record audio')
  const mic = await getMic()
  const mime = pickMime()
  const recorder = mime ? new MediaRecorder(mic, { mimeType: mime }) : new MediaRecorder(mic)
  const parts: Blob[] = []
  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size) parts.push(e.data)
  }
  const stopped = new Promise<void>((resolve) => {
    recorder.onstop = () => resolve()
  })
  recorder.start()
  await new Promise((r) => setTimeout(r, seconds * 1000))
  if (recorder.state !== 'inactive') recorder.stop()
  await stopped

  const blob = new Blob(parts, { type: recorder.mimeType || mime || 'audio/webm' })
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return { data: btoa(bin), mimeType: blob.type }
}

/** 0..1 loudness. Returns 0 before the analyser is up. */
export function micLevel(): number {
  if (!analyser || !buf) return 0
  analyser.getByteFrequencyData(buf as Uint8Array<ArrayBuffer>)
  let sum = 0
  // Skip the lowest bins — they're mostly rumble and mains hum.
  for (let i = 4; i < buf.length; i++) sum += buf[i]
  const avg = sum / (buf.length - 4) / 255
  // Voice sits low in this range; stretch it so the visuals actually move.
  return Math.min(1, avg * 3.2)
}

/** Analyser fed from an <audio> element, so the orb reacts while JARVIS talks. */
export function attachOutputAnalyser(el: HTMLAudioElement): () => number {
  const c = new AudioContext()
  const src = c.createMediaElementSource(el)
  const a = c.createAnalyser()
  a.fftSize = 512
  a.smoothingTimeConstant = 0.7
  src.connect(a)
  a.connect(c.destination)
  const b = new Uint8Array(a.frequencyBinCount)
  return () => {
    a.getByteFrequencyData(b as Uint8Array<ArrayBuffer>)
    let sum = 0
    for (let i = 2; i < b.length; i++) sum += b[i]
    return Math.min(1, sum / (b.length - 2) / 255 * 3)
  }
}
