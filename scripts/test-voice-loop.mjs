/**
 * Full voice round-trip test, through the real bridge endpoints:
 *
 *   1. EAR   — a spoken question (synthesized so the test needs no microphone)
 *               is POSTed to /stt and must come back as the right words.
 *   2. BRAIN — the transcript goes over the socket as an ask; the Kimi lane
 *               must answer it.
 *   3. MOUTH — the answer is POSTed to /tts and must come back as non-silent
 *               audio from the local VoiceStudio engine.
 *
 *   node scripts/test-voice-loop.mjs
 */
import { writeFileSync } from 'node:fs'
import WebSocket from 'ws'

const BRIDGE = 'http://127.0.0.1:8787'
const ORIGIN = { origin: 'http://localhost:5199' }
const QUESTION = 'What is five times nine? Answer with just the number.'

const post = async (path, body, headers = {}) => {
  const res = await fetch(`${BRIDGE}${path}`, { method: 'POST', headers, body })
  return res
}

// -- 1a. a spoken question, synthesized so the test needs no microphone -------
console.log('1a. synthesizing the question with /tts …')
const ttsQ = await post('/tts', JSON.stringify({ text: QUESTION }), { 'content-type': 'application/json', ...ORIGIN })
if (!ttsQ.ok) throw new Error(`/tts for the question failed: ${ttsQ.status} ${await ttsQ.text()}`)
const questionVoice = ttsQ.headers.get('x-mino-voice')
const questionWav = Buffer.from(await ttsQ.arrayBuffer())
console.log(`    voice: ${questionVoice}, ${questionWav.length} bytes`)

// -- 1b. the ear: /stt must hear the words back --------------------------------
console.log('1b. transcribing it with /stt …')
const stt = await post('/stt', questionWav, { 'content-type': 'audio/wav', ...ORIGIN })
if (!stt.ok) throw new Error(`/stt failed: ${stt.status} ${await stt.text()}`)
const { text: heard } = await stt.json()
console.log(`    heard: "${heard}"`)
if (!heard || !/five|5/i.test(heard)) throw new Error(`STT did not hear the question (got "${heard}")`)

// -- 2. the brain: the heard words go over the socket ---------------------------
console.log('2. asking the brain over the socket …')
const answer = await new Promise((resolveAnswer, reject) => {
  const ws = new WebSocket('ws://127.0.0.1:8787', { headers: ORIGIN })
  const timer = setTimeout(() => { ws.close(); reject(new Error('brain turn timed out')) }, 240_000)
  let text = ''
  ws.on('open', () => ws.send(JSON.stringify({ type: 'ask', text: heard, id: 'v1' })))
  ws.on('message', (data) => {
    let msg
    try { msg = JSON.parse(data.toString()) } catch { return }
    if (msg.ask && msg.ask !== 'v1') return
    if (msg.type === 'text') text += msg.delta ?? ''
    if (msg.type === 'done') { clearTimeout(timer); ws.close(); resolveAnswer(msg.text ?? text) }
    if (msg.type === 'error') { clearTimeout(timer); ws.close(); reject(new Error(msg.message)) }
  })
  ws.on('error', reject)
})
console.log(`    brain answered: "${answer}"`)
if (!/45|forty/.test(answer)) console.warn('    (note: expected "45" somewhere in the answer)')

// -- 3. the mouth: /tts must speak the answer, and not in silence ---------------
console.log('3. speaking the answer with /tts …')
const ttsA = await post('/tts', JSON.stringify({ text: answer }), { 'content-type': 'application/json', ...ORIGIN })
if (!ttsA.ok) throw new Error(`/tts for the answer failed: ${ttsA.status} ${await ttsA.text()}`)
const answerVoice = ttsA.headers.get('x-mino-voice')
const answerWav = Buffer.from(await ttsA.arrayBuffer())
writeFileSync('scripts/.voice-loop-answer.wav', answerWav)

// WAV: find the data chunk, read 16-bit PCM, measure loudness.
function rms(buf) {
  let off = 12
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4)
    const size = buf.readUInt32LE(off + 4)
    if (id === 'data') {
      let sum = 0
      const n = Math.floor(size / 2)
      for (let i = 0; i < n; i++) {
        const s = buf.readInt16LE(off + 8 + i * 2) / 32768
        sum += s * s
      }
      return n ? Math.sqrt(sum / n) : 0
    }
    off += 8 + size + (size % 2)
  }
  return 0
}
const loudness = rms(answerWav)
console.log(`    voice: ${answerVoice}, ${answerWav.length} bytes, RMS ${loudness.toFixed(4)}`)
if (answerVoice !== 'voicestudio') throw new Error(`expected the VoiceStudio voice, got ${answerVoice}`)
if (loudness < 0.005) throw new Error('the spoken answer is silent')

console.log('\nVOICE LOOP OK — ear heard, brain answered, mouth spoke.')
