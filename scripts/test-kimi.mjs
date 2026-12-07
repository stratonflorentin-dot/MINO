/**
 * Direct Kimi-lane test with .env.local loaded the same way the bridge
 * launcher loads it, so fetch-level failures show their real cause.
 *
 *   node scripts/test-kimi.mjs "prompt here"
 */
import { readFileSync } from 'node:fs'

for (const line of readFileSync('.env.local', 'utf8').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/)
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2]
}

const { kimiReply, kimiEnabled } = await import('../bridge/kimi.mjs')
console.log('enabled:', kimiEnabled())
const controller = new AbortController()
try {
  const out = await kimiReply(process.argv[2] ?? 'Reply with exactly: lane test ok', (n) => console.log('[tool]', n), [], { signal: controller.signal })
  console.log('OUT:', out)
} catch (e) {
  console.error('ERR:', e?.message)
  console.error('cause:', e?.cause)
}
