/**
 * MINO's eyes, when the Groq brain is the one talking.
 *
 * The Groq key carries no vision model at all — every model on it is text or
 * audio — so a camera frame has nowhere to go. Instead the frame is handed to a
 * multimodal model and what comes back is a description in plain text, which
 * the conversational model can reason about like any other tool result.
 *
 * There are two describers. The cloud one (OpenRouter, free vision tier) is
 * first because it answers in seconds. The local one (LM Studio on port 1234)
 * is the fallback, and the only path when no OpenRouter key is set. They fail
 * differently: the cloud describer can be rate-limited or unreachable, the
 * local one can be asleep, so a look degrades instead of dying.
 *
 * Two consequences worth knowing. The description is a second model's reading
 * of the picture, not the picture: the voice cannot point at something and say
 * "that". And the cloud path means the frame leaves this machine while the
 * camera is open — the chosen trade for speed, still on demand only and never
 * stored. With no OpenRouter key nothing leaves the computer at all.
 *
 * The local path is also SLOW. Gemma is a thinking model and LM Studio exposes
 * no switch that turns the thinking off — measured on this machine,
 * `reasoning: { effort: 'none' }` and a `think: false` chat template both
 * changed nothing. A look costs ~30s of image preprocessing on a CPU-only iGPU
 * plus ~220 reasoning tokens at roughly two tokens a second, so minutes are the
 * normal case and a small budget returns an empty answer because the reasoning
 * ate it. The budgets below are sized for the trace AND the description, and
 * the caller is expected to keep the client alive across the wait — the
 * browser drops a turn that has been silent for two minutes.
 */

const LOCAL_ENDPOINT =
  process.env.MINO_VISION_URL ?? 'http://127.0.0.1:1234/v1/chat/completions'
const LOCAL_MODEL = process.env.MINO_VISION_MODEL ?? 'google/gemma-4-e4b'
const CLOUD_ENDPOINT =
  process.env.MINO_VISION_CLOUD_URL ?? 'https://openrouter.ai/api/v1/chat/completions'
const CLOUD_MODEL =
  process.env.MINO_VISION_CLOUD_MODEL ?? 'google/gemma-4-31b-it:free'

/** Room for the reasoning trace (~220 tokens measured) plus the answer. */
const LOCAL_MAX_TOKENS = Number(process.env.MINO_VISION_MAX_TOKENS) || 512
/** Cloud is fast, so a generous budget costs nothing and avoids a truncated thought. */
const CLOUD_MAX_TOKENS = Number(process.env.MINO_VISION_CLOUD_MAX_TOKENS) || 1024

/** A local look measured ~230s on a busy machine, so 240s was a coin flip. */
const LOCAL_TIMEOUT_MS = Number(process.env.MINO_VISION_TIMEOUT_MS) || 300_000
/** Free cloud models can queue; a minute is patience without making the user wait forever. */
const CLOUD_TIMEOUT_MS = Number(process.env.MINO_VISION_CLOUD_TIMEOUT_MS) || 90_000

/**
 * What the describer is asked to do.
 *
 * Apparent gender and a rough age band are allowed on purpose: they are what a
 * person means by "understand who is in front of you", and they are readable
 * from a frame without pretending to knowledge nobody has. The rest is refused
 * on purpose. A model will happily guess a name or a mood from a face, and a
 * guess spoken aloud as a fact is worse than no answer — especially since
 * nothing here has ever been enrolled, so there is no identity to compare
 * against.
 */
const INSTRUCTION =
  'You are the eyes of a voice assistant. Describe what the camera frame shows, ' +
  'for an assistant that cannot see it and has to speak the answer aloud.\n\n' +
  'Answer the question below if there is one. Otherwise describe the person and ' +
  'the scene.\n\n' +
  'Rules: literal and specific — what is actually visible, not what is likely. ' +
  'Under 90 words. Say how many people are in the frame, and for each give an ' +
  'apparent gender and a rough age band (child, young adult, middle-aged, ' +
  'elderly) read from what is visible, then what they are doing, wearing and ' +
  'holding. Never a name, an identity, a medical state or an emotion, and never ' +
  'a claim to recognise anyone. If text is visible, transcribe it exactly. If ' +
  'the frame is dark, empty or unreadable, say so plainly rather than filling ' +
  'it in.'

/**
 * Marks an error the other describer might still recover from. A refused
 * connection, a rate limit or a dead provider says nothing about the frame, so
 * the fallback gets its turn. A malformed request or a truncated answer would
 * fail the same way twice, so it does not.
 */
class VisionError extends Error {
  constructor(message, fallback = false) {
    super(message)
    this.fallback = fallback
  }
}

function deadline(timeoutMs, signal) {
  return signal
    ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs)
}

/** The shared half: post a frame, pull the description out of the answer. */
async function post(endpoint, body, headers, timeoutMs, signal) {
  try {
    return await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: deadline(timeoutMs, signal),
    })
  } catch (err) {
    if (signal?.aborted) throw new VisionError('The look was cut short.')
    // The kind survives; the wording is each describer's own.
    throw new VisionError(err?.name === 'TimeoutError' ? 'timeout' : 'unreachable', true)
  }
}

async function readAnswer(response, lengthMsg, emptyMsg) {
  const payload = await response.json()
  const choice = payload?.choices?.[0]
  const text = choice?.message?.content
  if (typeof text !== 'string' || !text.trim()) {
    // Thinking models return the trace separately in `reasoning_content`, so
    // an empty answer means the budget ran out mid-thought rather than that
    // the model saw nothing. Say which, because the fixes are different.
    if (choice?.finish_reason === 'length') throw new VisionError(lengthMsg)
    throw new VisionError(emptyMsg, true)
  }
  return text.trim()
}

async function askCloud(messages, signal) {
  let response
  try {
    response = await post(
      CLOUD_ENDPOINT,
      { model: CLOUD_MODEL, max_tokens: CLOUD_MAX_TOKENS, temperature: 0.2, messages },
      { Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`, 'X-Title': 'MINO' },
      CLOUD_TIMEOUT_MS,
      signal,
    )
  } catch (err) {
    if (err.message === 'timeout') throw new VisionError('The cloud vision model took too long to look.', true)
    if (err.message === 'unreachable') throw new VisionError(`The cloud vision model is not reachable at ${CLOUD_ENDPOINT}.`, true)
    throw err
  }
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 300)
    const retryable = [401, 402, 429].includes(response.status) || response.status >= 500
    throw new VisionError(
      `The cloud vision model refused the frame (${response.status}). ${detail}`,
      retryable,
    )
  }
  return readAnswer(
    response,
    `The cloud vision model ran out of room before it answered. Raise MINO_VISION_CLOUD_MAX_TOKENS above ${CLOUD_MAX_TOKENS}.`,
    'The cloud vision model returned nothing about the frame.',
  )
}

async function askLocal(messages, signal) {
  let response
  try {
    response = await post(
      LOCAL_ENDPOINT,
      { model: LOCAL_MODEL, max_tokens: LOCAL_MAX_TOKENS, temperature: 0.2, messages },
      {},
      LOCAL_TIMEOUT_MS,
      signal,
    )
  } catch (err) {
    if (err.message === 'timeout') throw new VisionError('The local vision model took too long to look.', true)
    if (err.message === 'unreachable') {
      // A refused connection and a timeout are the same thing to the user: the
      // eyes are not there. Naming the fix beats reporting a socket error.
      throw new VisionError(
        `The local vision model is not reachable at ${LOCAL_ENDPOINT}. ` +
          `Start LM Studio, load ${LOCAL_MODEL}, and enable its server on port 1234.`,
        true,
      )
    }
    throw err
  }
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 300)
    throw new VisionError(
      `The local vision model refused the frame (${response.status}). ` +
        `It may not be loaded in LM Studio — expected ${LOCAL_MODEL}. ${detail}`,
    )
  }
  return readAnswer(
    response,
    `The local vision model ran out of room before it answered. ` +
      `Raise MINO_VISION_MAX_TOKENS above ${LOCAL_MAX_TOKENS}.`,
    'The local vision model returned nothing about the frame.',
  )
}

/**
 * @param {{ data: string, mimeType?: string, question?: string, signal?: AbortSignal }} frame
 *   Base64 image from the browser, what the model wanted to know, and the
 *   signal of the turn asking — a barge-in has to be able to cut a look short
 *   rather than leave it running underneath the next question.
 * @returns {Promise<string>} The description, as plain text.
 */
export async function describeFrame({ data, mimeType, question, signal }) {
  if (typeof data !== 'string' || !data) throw new Error('The camera returned no image.')

  const ask = String(question ?? '').trim().slice(0, 300)
  const messages = [
    {
      role: 'user',
      content: [
        { type: 'text', text: ask ? `${INSTRUCTION}\n\nQuestion: ${ask}` : INSTRUCTION },
        { type: 'image_url', image_url: { url: `data:${mimeType ?? 'image/jpeg'};base64,${data}` } },
      ],
    },
  ]

  if (process.env.OPENROUTER_API_KEY) {
    try {
      return await askCloud(messages, signal)
    } catch (err) {
      if (!err.fallback || signal?.aborted) throw err
      console.warn(`[mino] cloud vision failed (${err.message}); falling back to local`)
    }
  }
  return askLocal(messages, signal)
}
