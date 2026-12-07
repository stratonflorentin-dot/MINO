import { KokoroTTS } from 'kokoro-js'
let t = Date.now()
const tts = await KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', { dtype: process.argv[2] || 'q8', device: 'cpu' })
console.log('load', Date.now() - t, 'ms')
for (const s of ['Very good, sir.', 'The render is complete, and all systems are online. Shall I open the report for you?']) {
  t = Date.now()
  const audio = await tts.generate(s, { voice: 'bm_george' })
  const secs = audio.audio.length / audio.sampling_rate
  console.log(`${s.length} chars: ${Date.now() - t} ms for ${secs.toFixed(1)} s of audio`)
  await audio.save(`${process.env.TEMP}/kokoro-${s.length}.wav`)
}
