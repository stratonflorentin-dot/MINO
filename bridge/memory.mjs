import { readFile, writeFile, rename, mkdir } from 'node:fs/promises'
import { resolve, dirname } from 'node:path'

/**
 * What MINO knows between conversations.
 *
 * The conversation record in server.mjs lives for one socket: a reconnect, a
 * restart or a second window all start him with total amnesia, which is why
 * telling him something twice in a week feels like talking to a stranger. This
 * is the part that survives — a small list of plain statements on disk, loaded
 * into his system prompt every turn and editable by him with three tools.
 *
 * Deliberately a flat list of sentences rather than a schema. Anything
 * structured would have to be guessed at by a model mid-conversation, and a
 * wrong guess is a wrong fact that then looks authoritative for ever. A
 * sentence is what he already says out loud, so it is what he stores.
 *
 * The hard constraint is size, not storage: the whole block is re-sent on every
 * request, and Groq meters 8000 tokens a minute, so a memory that grows without
 * a ceiling eventually eats the budget of the answer it was meant to improve.
 */

const FILE = resolve(process.env.MINO_MEMORY_FILE || '.mino/memory.json')

/** Entries kept on disk. Older ones fall off the end. */
const MAX_ENTRIES = 200
/** Characters of memory injected into a prompt — roughly 400 tokens. */
const MAX_PROMPT_CHARS = 1600
/** One entry cannot be an essay. */
const MAX_TEXT = 400

let cache = null

const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

async function load() {
  if (cache) return cache
  try {
    const parsed = JSON.parse(await readFile(FILE, 'utf8'))
    cache = Array.isArray(parsed?.entries)
      ? parsed.entries.filter((e) => e && typeof e.text === 'string').slice(-MAX_ENTRIES)
      : []
  } catch {
    // A missing file is the normal first run. A corrupt one is not worth
    // losing the assistant over — start empty and let the next write replace it.
    cache = []
  }
  return cache
}

async function save(entries) {
  cache = entries
  await mkdir(dirname(FILE), { recursive: true })
  // Written aside and renamed: a crash mid-write would otherwise leave the one
  // file holding everything he knows truncated to nothing.
  const tmp = `${FILE}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify({ entries }, null, 2), 'utf8')
  await rename(tmp, FILE)
}

/**
 * Store one statement. An identical statement already there is refreshed rather
 * than duplicated — he is told the same things often, and twenty copies of
 * "prefers short answers" would crowd out nineteen other facts.
 */
export async function remember(text) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT)
  if (!clean) throw new Error('Nothing to remember.')
  const entries = await load()
  const key = norm(clean)
  const hit = entries.find((e) => norm(e.text) === key)
  const at = new Date().toISOString()
  if (hit) {
    hit.text = clean
    hit.at = at
  } else {
    entries.push({ id: `m${entries.length + 1}-${Date.now().toString(36)}`, text: clean, at })
  }
  await save(entries.slice(-MAX_ENTRIES))
  return hit ? `Updated what you already knew: "${clean}"` : `Remembered: "${clean}"`
}

/** Drop a stored statement, matched on its words rather than an id nobody can
 *  see. Removing a fact that turned out to be wrong matters as much as adding
 *  one — a stale memory is worse than none, because it is believed. */
export async function forget(text) {
  const key = norm(text)
  if (!key) throw new Error('Say which thing to forget.')
  const entries = await load()
  const words = key.split(' ')
  const kept = entries.filter((e) => {
    const n = norm(e.text)
    if (n === key) return false
    // A near-total overlap is the same statement with a word or two different.
    const hits = words.filter((w) => n.includes(w)).length
    return hits / words.length < 0.8
  })
  if (kept.length === entries.length) return 'Nothing stored matched that.'
  await save(kept)
  const gone = entries.length - kept.length
  return `Forgot ${gone} note${gone === 1 ? '' : 's'}.`
}

/**
 * Look something up. Scored by shared words rather than a database query: the
 * list is small, and a vague question ("what does he like") should still bring
 * back the notes that mention liking.
 */
export async function recall(query) {
  const entries = await load()
  if (!entries.length) return 'You have not been told anything to remember yet.'

  const key = norm(query ?? '')
  if (!key) {
    const recent = entries.slice(-10).reverse()
    return recent.map((e) => `- ${e.text} (${e.at.slice(0, 10)})`).join('\n')
  }

  const words = [...new Set(key.split(' ').filter((w) => w.length > 2))]
  const scored = entries
    .map((e) => {
      const n = norm(e.text)
      const hits = words.filter((w) => n.includes(w)).length
      return { e, score: hits }
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 8)

  if (!scored.length) return `Nothing stored matches "${query}".`
  return scored.map(({ e }) => `- ${e.text} (${e.at.slice(0, 10)})`).join('\n')
}

/**
 * The block that goes into the system prompt, newest first so the freshest
 * facts are the ones that survive the character cap. Empty string when there is
 * nothing, which keeps the prompt of a first-run MINO exactly as it was.
 */
export async function memoryBlock() {
  const entries = await load()
  if (!entries.length) return ''
  const lines = []
  let size = 0
  for (const e of entries.slice().reverse()) {
    const line = `- ${e.text}`
    if (size + line.length > MAX_PROMPT_CHARS) break
    lines.push(line)
    size += line.length + 1
  }
  return `What you already know, kept between conversations:\n${lines.reverse().join('\n')}`
}
