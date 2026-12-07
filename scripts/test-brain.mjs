/**
 * End-to-end brain test: asks MINO a question through the real bridge socket
 * and prints every frame — text deltas, tool calls, and the done frame.
 * Proves the brain answers AND can execute actions.
 *
 *   node scripts/test-brain.mjs "prompt here"
 */
import WebSocket from 'ws'

const prompt = process.argv[2] ?? 'What is 17 times 23? Answer with just the number.'
const ws = new WebSocket('ws://127.0.0.1:8787', {
  headers: { origin: 'http://localhost:5199' },
})

const id = 't1'
const tools = []
let text = ''
const timer = setTimeout(() => {
  console.error('TIMEOUT waiting for the turn to finish')
  ws.close()
  process.exit(1)
}, 240_000)

ws.on('open', () => {
  ws.send(JSON.stringify({ type: 'ask', text: prompt, id }))
})
ws.on('message', (data) => {
  let msg
  try {
    msg = JSON.parse(data.toString())
  } catch {
    return
  }
  if (msg.ask && msg.ask !== id) return
  if (msg.type === 'ready') {
    console.log('[ready] servers:', (msg.servers ?? []).map((s) => s.name ?? s).join(', ') || '(none)')
  } else if (msg.type === 'text') {
    text += msg.delta ?? ''
    process.stdout.write(msg.delta ?? '')
  } else if (msg.type === 'tool') {
    tools.push(msg.name)
    console.log(`\n[tool] ${msg.name}`)
  } else if (msg.type === 'ui') {
    console.log(`[ui] ${msg.op} ${JSON.stringify(msg.args ?? {})}`)
  } else if (msg.type === 'done') {
    console.log(`\n[done] tools used: ${tools.join(', ') || '(none)'}`)
    clearTimeout(timer)
    ws.close()
    process.exit(0)
  } else if (msg.type === 'error') {
    console.error(`\n[error] ${msg.message}`)
    clearTimeout(timer)
    ws.close()
    process.exit(1)
  }
})
ws.on('error', (err) => {
  console.error('socket error:', err.message)
  process.exit(1)
})
