/** Bland outbound calls for decisions the user has explicitly asked MINO to call about. */
import { spawnSync } from 'node:child_process'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PROJECT = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const PRIVATE = join(PROJECT, '.mino')
const KEY_FILE = join(PRIVATE, 'call-me-key.dpapi')
const CONFIG_FILE = join(PRIVATE, 'call-me.json')
const API = 'https://api.bland.ai/v1'
const POLL_MS = 5000
const MAX_WAIT_MS = 8 * 60_000

function credentials() {
  if (!existsSync(KEY_FILE) || !existsSync(CONFIG_FILE)) {
    throw new Error('Call-me is not configured. Run scripts\\setup-call-me.ps1 and enter your Bland key and phone number there; never paste the key into chat.')
  }
  const config = JSON.parse(readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, ''))
  const encrypted = readFileSync(KEY_FILE, 'utf8').trim()
  const ps = `$s=ConvertTo-SecureString '${encrypted.replace(/'/g, "''")}'; $b=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($s); try {[Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)} finally {[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b)}`
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')], { encoding: 'utf8', windowsHide: true })
  const key = result.status === 0 ? result.stdout.trim() : ''
  if (!key || !/^\+[1-9]\d{7,14}$/.test(config.phone ?? '')) {
    throw new Error('Call-me setup is unreadable for this Windows account. Run scripts\\setup-call-me.ps1 again.')
  }
  return { key, phone: config.phone }
}

async function bland(path, key, options = {}, signal) {
  const response = await fetch(`${API}${path}`, {
    ...options,
    headers: { authorization: key, 'content-type': 'application/json', ...options.headers },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(body.message || body.error || `Bland API returned HTTP ${response.status}.`)
  return body
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Place one call, poll only that call, and return its transcript and summary. */
export async function callUser({ question, context = '', signal }) {
  const prompt = String(question ?? '').trim()
  if (prompt.length < 8 || prompt.length > 500) throw new Error('Give MINO one short, specific decision question (8–500 characters).')
  const { key, phone } = credentials()
  const task = [
    'You are calling on behalf of the user’s MINO AI assistant. MINO needs one decision to continue a task.',
    `Question: ${prompt}`,
    context ? `Brief context, only if needed: ${String(context).slice(0, 700)}` : '',
    'Speak briefly and plainly, with no small talk. Ask one follow-up only if the answer is unclear. Repeat the answer and confirm it. If the user says “you decide” or cannot talk, report that MINO should use its best judgment and end the call. Do not make decisions for them, promise anything, or discuss unrelated topics. Before ending, ask whether they have anything else to add.',
  ].filter(Boolean).join('\n\n')

  const started = await bland('/calls', key, {
    method: 'POST',
    body: JSON.stringify({
      phone_number: phone,
      task,
      first_sentence: 'Hello, this is MINO calling with one quick question. Is now a good time?',
      wait_for_greeting: true,
      max_duration: 5,
      interruptibility: 3,
      summary_prompt: 'In 1–3 sentences, state exactly what the user decided or answered, including conditions. If no clear answer, say so. Add nothing they did not say.',
      voicemail: { action: 'leave_message', message: `Hi, this is MINO. I need your decision on this: ${prompt.slice(0, 220)}. Check MINO when you can.` },
      record: false,
    }),
  }, signal)
  if (started.status !== 'success' || !started.call_id) throw new Error(started.message || 'Bland did not start the call.')

  const deadline = Date.now() + MAX_WAIT_MS
  let details = null
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error(`The wait was interrupted, but call ${started.call_id} may still be active. Do not place another call.`)
    await sleep(POLL_MS)
    details = await bland(`/calls/${encodeURIComponent(started.call_id)}`, key, {}, signal)
    const status = String(details.status ?? '').toLowerCase()
    if (details.completed === true || ['completed', 'failed', 'busy', 'no-answer', 'canceled'].includes(status)) break
  }
  if (!details || (details.completed !== true && !['completed', 'failed', 'busy', 'no-answer', 'canceled'].includes(String(details.status ?? '').toLowerCase()))) {
    return `Call ${started.call_id} is still in progress. Do not place another call; check this same call again later.`
  }
  if (!details.summary && details.completed === true) {
    const summaryDeadline = Date.now() + 60_000
    while (!details.summary && Date.now() < summaryDeadline) {
      if (signal?.aborted) throw new Error(`The wait was interrupted; call ${started.call_id} has ended. Do not place another call.`)
      await sleep(POLL_MS)
      details = await bland(`/calls/${encodeURIComponent(started.call_id)}`, key, {}, signal)
    }
  }
  const transcript = String(details.concatenated_transcript ?? '').slice(-5000)
  const humanAnswered = details.status === 'completed' && details.answered_by !== 'voicemail' && /\buser\s*:/i.test(transcript)
  return JSON.stringify({
    call_id: started.call_id,
    status: details.status,
    answered_by: details.answered_by ?? null,
    user_answered: humanAnswered,
    summary: details.summary ?? null,
    transcript,
    error: details.error_message ?? null,
  })
}
