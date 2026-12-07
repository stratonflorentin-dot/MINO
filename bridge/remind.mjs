import { readFile, writeFile, rename, mkdir } from 'node:fs/promises'
import { resolve, dirname } from 'node:path'

/**
 * Reminders that outlive the turn that set them.
 *
 * A reminder is the one thing an assistant cannot do by answering: it has to
 * speak when nobody has spoken to it. So it lives here, in the bridge process,
 * on a two-second tick, and is written to disk the moment it is set — a restart
 * between "remind me in ten minutes" and the ten minutes ending would otherwise
 * quietly drop the one thing he was asked to do later.
 *
 * Delivery is a sink the server registers per connected interface rather than a
 * socket held here, because the window that set the reminder is not necessarily
 * the one still open when it falls due. With no sink there is nowhere to say it,
 * and the reminder stays queued instead of being spent on nothing.
 */

const FILE = resolve(process.env.MINO_REMINDERS_FILE || '.mino/reminders.json')
const TICK_MS = 2000
const MAX_ITEMS = 50
/** A week ahead is the horizon worth keeping; beyond that this is a calendar. */
const MAX_AHEAD_MS = 7 * 24 * 60 * 60 * 1000

let items = null
let sink = null
let ticking = false

/** Where a due reminder goes. `null` when no interface is connected. */
export function setReminderSink(fn) {
  sink = typeof fn === 'function' ? fn : null
}

/**
 * Clears only if it is still the caller's own sink. Two windows can be open at
 * once, and an older one closing must not mute the newer one that took over.
 */
export function clearReminderSink(fn) {
  if (sink === fn) sink = null
}

async function load() {
  if (items) return items
  try {
    const parsed = JSON.parse(await readFile(FILE, 'utf8'))
    items = Array.isArray(parsed?.items)
      ? parsed.items
          .filter((r) => r && typeof r.text === 'string' && Number(r.due) > 0)
          .slice(-MAX_ITEMS)
      : []
  } catch {
    // Nothing on disk is the normal first run. A file that will not parse is
    // not worth losing the bridge over.
    items = []
  }
  return items
}

async function save() {
  await mkdir(dirname(FILE), { recursive: true })
  const tmp = `${FILE}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify({ items }, null, 2), 'utf8')
  await rename(tmp, FILE)
}

const clock = (ms) =>
  new Date(ms).toLocaleString('en-GB', {
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour16: false,
  })

function start() {
  if (ticking) return
  ticking = true
  const tick = setInterval(async () => {
    try {
      const list = await load()
      const now = Date.now()
      const due = list.filter((r) => r.due <= now)
      // Checked before anything is written: with no window connected there is
      // nobody to tell, and a reminder spent on an empty room is a reminder
      // lost. It stays on disk and fires the moment a face comes back.
      if (!due.length || !sink) return
      items = list.filter((r) => r.due > now)
      await save()
      for (const r of due) {
        try {
          sink(r.text)
        } catch {
          /* a socket that closed between the check and the send */
        }
      }
    } catch (err) {
      console.warn('[mino] reminder tick failed:', err?.message ?? err)
    }
  }, TICK_MS)
  // Never hold the process open for a reminder: the bridge should still exit
  // when the user stops it, rather than waiting on a timer.
  tick.unref?.()
}

/** Re-time whatever survived a restart. Called once when the bridge comes up. */
export async function rearmReminders() {
  const list = await load()
  start()
  const late = list.filter((r) => r.due <= Date.now()).length
  if (list.length) {
    console.log(
      `[mino] ${list.length} reminder${list.length === 1 ? '' : 's'} waiting` +
        (late ? `, ${late} already due` : ''),
    )
  }
}

function dueFrom(args) {
  const mins = Number(args?.in_minutes)
  if (Number.isFinite(mins) && mins > 0) {
    if (mins * 60_000 > MAX_AHEAD_MS) {
      throw new Error('That is more than a week away — keep reminders within a week.')
    }
    return Date.now() + Math.round(mins * 60_000)
  }

  const at = String(args?.at ?? '').trim()
  const m = /^(\d{1,2}):(\d{2})$/.exec(at)
  if (m) {
    const hour = Number(m[1])
    const minute = Number(m[2])
    if (hour > 23 || minute > 59) throw new Error(`"${at}" is not a clock time.`)
    const when = new Date()
    when.setHours(hour, minute, 0, 0)
    // A time already gone today means the next one, not an instant firing.
    if (when.getTime() <= Date.now()) when.setDate(when.getDate() + 1)
    return when.getTime()
  }

  throw new Error('Give either in_minutes, or at as a clock time like 18:30.')
}

export async function remind(args) {
  const text = String(args?.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 300)
  if (!text) throw new Error('Say what to remind them about.')
  const due = dueFrom(args)

  const list = await load()
  list.push({ id: `r${Date.now().toString(36)}`, text, due })
  items = list.slice(-MAX_ITEMS)
  await save()
  start()
  return `Reminder set for ${clock(due)}: "${text}"`
}

/**
 * Cancel by words rather than by id — the ids are internal, and nobody can be
 * expected to quote one back from a spoken list. With no words at all this is
 * the listing, which saves a third tool and the prompt tokens it would cost on
 * every single request.
 */
export async function cancelReminder(args) {
  const list = await load()
  const key = String(args?.text ?? '').trim().toLowerCase()

  if (!key) {
    if (!list.length) return 'No reminders are waiting.'
    return list
      .slice()
      .sort((a, b) => a.due - b.due)
      .map((r) => `- ${clock(r.due)}: ${r.text}`)
      .join('\n')
  }

  const kept = list.filter((r) => {
    const t = r.text.toLowerCase()
    return !t.includes(key) && !key.includes(t)
  })
  if (kept.length === list.length) return `No reminder matched "${key}".`
  items = kept
  await save()
  const gone = list.length - kept.length
  return `Cancelled ${gone} reminder${gone === 1 ? '' : 's'}.`
}
