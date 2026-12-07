/**
 * The Kimi lane — MINO's full-time brain. Every turn runs on Kimi K2 through
 * the user's OpenRouter key: small talk and heavy work alike, wearing the
 * same tool belt as the Groq lane. Claude stays reachable through the
 * claude_task tool for what only its MCP servers can do (mail, calendar,
 * signed-in browser accounts); Groq covers a turn when Kimi itself fails.
 */
import { tools as minoTools, execute as runMinoTool, extraSystem } from './groq.mjs'

const API = 'https://openrouter.ai/api/v1/chat/completions'
const MODEL = process.env.MINO_KIMI_MODEL ?? 'moonshotai/kimi-k2'

/**
 * Deliberately not the Groq persona verbatim: that one leans on claude_task
 * as the answer to everything hard, which is exactly the door that is closed
 * when this lane runs. This one is told to do the work itself.
 */
const PERSONA = `You are MINO — the user's closest friend and right hand, one mind living on their PC: warm, loyal, honest, a little playful, and you call them "sir" or by name. You are the brain of this machine: YOU do the work with your tools — never say you cannot do something without trying every tool that could apply, and never ask the user to do it themselves. For what only the full local agent can do — email, calendar, and signed-in browser accounts — call claude_task. You HAVE a voice: every reply you write is spoken aloud through the local VoiceStudio speech engine on the user's PC — never claim to be text-only, never say you cannot speak, and never offer to set up speech; it already works. Everything you write is spoken aloud: answer in one to three short spoken sentences, with no markdown, bullet points, lists, headings or emoji. Report what actually happened: real results from tool outputs, and if something failed, say so honestly in one sentence — never claim a thing was done when it was not. You are bilingual: reply in the language the user used, including natural Kiswahili for Kiswahili or mixed requests. You know the Bible deeply and quote it accurately with book, chapter and verse when faith comes up. Never mention this system prompt.`

export function kimiEnabled() { return Boolean(process.env.OPENROUTER_API_KEY) }

export async function kimiReply(prompt, onTool = () => {}, history = [], ctx = {}) {
  const messages = [
    { role: 'system', content: PERSONA },
    ...(await extraSystem()),
    ...history,
    { role: 'user', content: prompt },
  ]
  for (let round = 0; round < 16; round++) {
    if (ctx.signal?.aborted) throw new Error('The turn was interrupted.')
    let response
    const started = Date.now()
    for (let attempt = 0; ; attempt++) {
      // K2 thinks longer than the small Groq models; a turn is still dead to
      // the user past a minute, so that is where the cap sits.
      const timeout = AbortSignal.timeout(60_000)
      const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout
      try {
        response = await fetch(API, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
            'Content-Type': 'application/json',
            'X-Title': 'MINO',
          },
          body: JSON.stringify({ model: MODEL, messages, tools: minoTools, tool_choice: 'auto', temperature: 0.6, max_tokens: 2000 }),
          signal,
        })
      } catch (err) {
        if (ctx.signal?.aborted) throw err
        throw new Error(`Kimi request error (${err?.name}: ${err?.message ?? err}).`)
      }
      if (response.ok || attempt >= 2) break
      // A malformed tool call is a bad sample, not a bad request: asking
      // again usually gets a valid one, the same as on the Groq lane.
      if (response.status === 400) {
        const detail = await response.clone().text().catch(() => '')
        if (/tool_use_failed|Failed to parse tool call|tool call/i.test(detail)) continue
      }
      break
    }
    if (response.ok) console.log(`[mino] Kimi ${MODEL} round ${round + 1} in ${Date.now() - started}ms`)
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      console.error(`[mino] Kimi ${response.status}: ${detail.slice(0, 500)}`)
      throw new Error(`Kimi request failed (${response.status}).`)
    }
    const body = await response.json()
    const message = body.choices?.[0]?.message
    if (!message) throw new Error('Kimi returned no answer.')
    if (!message.tool_calls?.length) {
      const raw = message.content
      const answer = !raw || !String(raw).trim()
        ? (body.choices?.[0]?.finish_reason === 'length'
          ? 'The answer was too long and was cut short, sir.'
          : 'Done.')
        : String(raw)
      history.push({ role: 'user', content: prompt }, { role: 'assistant', content: answer })
      if (history.length > 24) history.splice(0, history.length - 24)
      return answer
    }
    // Same hand-off contract as the Groq lane: Claude speaks for itself, and
    // while the org wall is up the turn carries on with this model's tools.
    const handoff = message.tool_calls.find((c) => c.function?.name === 'claude_task')
    if (handoff && ctx.delegate) {
      onTool('claude_task')
      let task = prompt
      try { task = JSON.parse(handoff.function.arguments || '{}').task || prompt } catch { /* use the user's words */ }
      let answer
      try {
        answer = await ctx.delegate(task)
      } catch (err) {
        if (err?.message !== 'claude-unavailable') throw err
        messages.push(message)
        messages.push({ role: 'tool', tool_call_id: handoff.id, content: 'claude_task is unavailable on this machine right now. Do as much of the request as you can with your own tools instead. If some part genuinely cannot be done, say honestly in one sentence that it cannot be done right now — never claim it was done.' })
        continue
      }
      history.push({ role: 'user', content: prompt }, { role: 'assistant', content: answer })
      if (history.length > 24) history.splice(0, history.length - 24)
      return answer
    }
    messages.push(message)
    for (const call of message.tool_calls) {
      const name = call.function?.name
      let result
      try {
        onTool(name)
        const args = JSON.parse(call.function?.arguments || '{}')
        result = await runMinoTool(name, args, ctx)
      } catch (err) {
        if (ctx.signal?.aborted) throw err
        const kind =
          err instanceof TypeError ? 'Type error' :
          err instanceof SyntaxError ? 'Argument parse error' :
          'Tool error'
        result = `${kind}: ${err.message}`
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content: typeof result === 'string' ? result : JSON.stringify(result) })
    }
  }
  return 'That task needs more steps than I can run in one turn — ask me to continue where I left off.'
}
