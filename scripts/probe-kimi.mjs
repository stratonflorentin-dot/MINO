/**
 * One-off probe: which Kimi model id does our OpenRouter key answer on?
 * Prints only the model id and status — never the key.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const env = Object.fromEntries(
  readFileSync(join(root, '.env.local'), 'utf8')
    .split('\n')
    .map((l) => l.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/))
    .filter(Boolean)
    .map((m) => [m[1], m[2].replace(/^['"]|['"]$/g, '')]),
)
const key = env.OPENROUTER_API_KEY
if (!key) {
  console.log('no OPENROUTER_API_KEY in .env.local')
  process.exit(1)
}

for (const model of ['moonshotai/kimi-k2-0905', 'moonshotai/kimi-k2', 'moonshotai/kimi-k2-thinking']) {
  try {
    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'X-Title': 'MINO' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply with the word: ok' }], max_tokens: 8 }),
      signal: AbortSignal.timeout(45_000),
    })
    const body = await res.json().catch(() => ({}))
    if (res.ok) {
      console.log(`${model} -> OK: ${JSON.stringify(body.choices?.[0]?.message?.content).slice(0, 60)}`)
    } else {
      console.log(`${model} -> ${res.status}: ${String(body?.error?.message ?? '').slice(0, 100)}`)
    }
  } catch (err) {
    console.log(`${model} -> fetch failed: ${err?.message}`)
  }
}
