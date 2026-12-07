/**
 * Speech to text, for anything on the bridge that has audio bytes.
 *
 * It used to live inline in the /stt HTTP handler, which meant the only way for
 * the bridge itself to hear something was to POST to its own socket. A look
 * through the camera now records a few seconds of the room alongside the frame,
 * and that audio needs the same transcriber the spoken commands use — so the
 * Scribe call lives here and the endpoint is one caller of several.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * Whisper's invented lines.
 *
 * Given silence, breath or room noise, Whisper does not return nothing — it
 * returns the most likely caption from its training data, which is YouTube
 * subtitles: "Thank you.", "Gracias.", "Obrigado.", "Terima kasih telah
 * menonton!". Every one of those reached MINO as a question, and a new
 * question cancels the answer in progress, so real requests were being cut off
 * by phantoms a second later. Three checks, cheapest last:
 *
 *   1. per segment, drop what Whisper itself rates as probably not speech or
 *      transcribed with low confidence;
 *   2. a short utterance in a language the user does not speak is dropped
 *      (MINO_STT_LANGUAGES, default English and Kiswahili);
 *   3. a whole transcript that is only a stock caption is dropped.
 */
const LANGUAGES = new Set(
  (process.env.MINO_STT_LANGUAGES ?? 'english,swahili,en,sw').toLowerCase().split(/\s*,\s*/),
)
const PHANTOMS = new Set([
  'thank you', 'thanks', 'thank you very much', 'thanks for watching', 'thank you for watching',
  'thanks for watching!', 'please subscribe', 'subscribe', 'like and subscribe', 'bye', 'bye bye',
  'you', 'oh', 'hmm', 'mm', 'uh', 'um', 'ah', 'the end', 'music',
  'gracias', 'obrigado', 'obrigada', 'e aí', 'merci', 'danke', 'terima kasih', 'terima kasih telah menonton',
  'subtitles by the amara.org community', 'ご視聴ありがとうございました', 'продолжение следует',
])
const norm = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}' ]+/gu, ' ').replace(/\s+/g, ' ').trim()

/**
 * Background TV loves one-word loops — "E aí E aí E aí E aí ..." sailed past
 * every other check (long enough to not be "short", not a single stock
 * caption) and each one cancelled the answer being made. Six or more tokens
 * drawn from a vocabulary of one or two words is mechanical, not a question.
 */
function isMechanicalRepetition(text) {
  const toks = norm(text).split(' ').filter(Boolean)
  return toks.length >= 6 && new Set(toks).size <= 2
}

export function filterWhisper(data) {
  const segments = Array.isArray(data.segments) ? data.segments : null
  const kept = segments
    ? segments.filter((s) => !(s.no_speech_prob >= 0.6 || s.avg_logprob < -1.1 || s.compression_ratio > 2.6))
    : null
  const text = (kept ? kept.map((s) => s.text).join(' ') : (data.text ?? '')).replace(/\s+/g, ' ').trim()
  const words = text.split(' ').filter(Boolean).length
  const lang = String(data.language ?? '').toLowerCase()
  let reason = ''
  if (segments && kept.length < segments.length && !text) reason = 'low confidence, probably not speech'
  else if (!norm(text)) reason = 'no words'
  // Only English and Kiswahili are conversation; everything else is the TV.
  // Short detections in other languages were already dropped — length made no
  // difference to how often a foreign-language transcript was a phantom, so
  // the word-count exemption is gone.
  else if (lang && !LANGUAGES.has(lang)) reason = `${lang} speech`
  else if (/^\s*([[(*♪][^\])*♪]*[\])*♪]\s*)+$/.test(text)) reason = 'sound tag, not speech'
  else if (PHANTOMS.has(norm(text))) reason = 'stock caption'
  else if (isMechanicalRepetition(text)) reason = 'repeated word, probably background'
  if (reason) {
    console.log(`[mino] heard "${(data.text ?? '').trim().slice(0, 60)}" — ignored (${reason})`)
    return ''
  }
  return text
}

function groqKey() {
  return process.env.GROQ_API_KEY?.trim() ?? null
}

function elevenKey() {
  if (process.env.ELEVENLABS_API_KEY) return process.env.ELEVENLABS_API_KEY.trim()
  try {
    const cfg = JSON.parse(
      readFileSync(join(homedir(), '.claude.json'), 'utf8'),
    )
    return cfg.mcpServers?.elevenlabs?.env?.ELEVENLABS_API_KEY?.trim() ?? null
  } catch {
    return null
  }
}

/**
 * @param {Buffer} bytes Raw audio, exactly as recorded or uploaded.
 * @param {string} mimeType What the recorder reported; the file extension is
 *   the only hint Scribe gets about the codec, so it is derived from this.
 * @returns {Promise<{ text: string }>}
 */
export async function transcribeAudio(bytes, mimeType) {
  const type = mimeType || 'audio/webm'
  const ext = type.includes('ogg')
    ? 'ogg'
    : type.includes('mp4') || type.includes('mpeg')
      ? 'mp4'
      : type.includes('wav')
        ? 'wav'
        : 'webm'

  // Groq Whisper first: it is free and uses the project's own key, while the
  // ElevenLabs account is a shared resource that can run out of credits — which
  // leaves MINO deaf until the transcript comes back from somewhere that works.
  const gkey = groqKey()
  if (gkey) {
    try {
      const gform = new FormData()
      gform.append('model', 'whisper-large-v3')
      // verbose_json carries per-segment confidence and the detected language,
      // which is what lets phantom transcripts be told from speech below.
      gform.append('response_format', 'verbose_json')
      gform.append('temperature', '0')
      gform.append('file', new Blob([bytes], { type }), `speech.${ext}`)
      const groq = await fetch(
        'https://api.groq.com/openai/v1/audio/transcriptions',
        { method: 'POST', headers: { Authorization: `Bearer ${gkey}` }, body: gform },
      )
      if (groq.ok) return { text: filterWhisper(await groq.json()) }
    } catch {
      // Fall through to ElevenLabs; the bridge keeps working either way.
    }
  }

  const key = elevenKey()
  if (!key) {
    const err = new Error('no speech-to-text key (neither Groq nor ElevenLabs)')
    err.status = 503
    throw err
  }

  const form = new FormData()
  form.append('model_id', 'scribe_v1')
  form.append('file', new Blob([bytes], { type }), `speech.${ext}`)

  const upstream = await fetch('https://api.elevenlabs.io/v1/speech-to-text', {
    method: 'POST',
    headers: { 'xi-api-key': key },
    body: form,
  })
  if (!upstream.ok) {
    const err = new Error((await upstream.text()).slice(0, 300))
    // The old inline handler passed ElevenLabs' status straight through.
    err.status = upstream.status
    throw err
  }
  const data = await upstream.json()
  return { text: (data.text ?? '').trim() }
}
