/**
 * MINO's browser control, driven straight through Chrome DevTools Protocol.
 *
 * The previous driver (chrome.mjs) reached Chrome through the Claude browser
 * extension's native-host socket — a Unix socket under /tmp, which does not
 * exist on Windows and cannot be created by the extension either. This machine
 * had no extension and no native host, so every chrome_* tool failed before it
 * did anything. Rather than ask the user to install a macOS-shaped extension,
 * this file launches a dedicated MINO Chrome with remote debugging enabled and
 * drives it over CDP directly.
 *
 * The profile is separate from the user's daily Chrome on purpose: it lives in
 * .mino/chrome and is signed in once, then stays signed in. Everything that is
 * behind a login (mail, calendar, dashboards) is reachable there without
 * touching the user's real profile, and the two browsers do not fight over the
 * profile lock.
 */

import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import WebSocket from 'ws'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const PROFILE = join(ROOT, '.mino', 'chrome')
const PORT = Number(process.env.MINO_CHROME_PORT ?? 9333)
const ENDPOINT = `http://127.0.0.1:${PORT}`
const CALL_TIMEOUT_MS = 30_000

/** Find chrome.exe on this Windows machine, in the usual places. */
function chromeExe() {
  const candidates = [
    process.env.PROGRAMFILES && join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env['PROGRAMFILES(X86)'] && join(process.env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].filter(Boolean)
  return candidates.find((p) => existsSync(p)) ?? null
}

let launched = false
let launching = null

/** Start the MINO Chrome with remote debugging, once. */
async function ensureBrowser() {
  if (launched) return
  if (launching) return launching
  launching = (async () => {
    const exe = chromeExe()
    if (!exe) throw new Error('Chrome is not installed in the usual places on this machine.')
    await mkdir(PROFILE, { recursive: true })
    const child = spawn(
      exe,
      [
        `--remote-debugging-port=${PORT}`,
        `--user-data-dir=${PROFILE}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--remote-allow-origins=*',
        '--restore-last-session',
      ],
      { detached: true, stdio: 'ignore' },
    )
    child.unref()
    // Chrome takes a moment to open the debugging port. Wait for it rather than
    // asking the first tool call to trip over a not-yet-listening port.
    const deadline = Date.now() + 15_000
    for (;;) {
      if (Date.now() > deadline) throw new Error('Chrome did not open its debugging port in time.')
      try {
        const res = await fetch(`${ENDPOINT}/json/version`)
        if (res.ok) break
      } catch {
        /* not up yet */
      }
      await new Promise((r) => setTimeout(r, 250))
    }
    launched = true
  })()
  try {
    await launching
  } finally {
    launching = null
  }
}

// -- accounts -----------------------------------------------------------------

/**
 * The user's Chrome accounts, read from their real Chrome's Local State.
 *
 * Chrome refuses remote debugging on its everyday profile directory (a
 * security change in Chrome 136), and its saved logins are encrypted to that
 * directory, so the MINO browser cannot borrow them. What it can do is keep a
 * profile of its own per account: chrome_use_account opens one, the user
 * signs in once on the Google page it shows (email prefilled), and from then
 * on that account stays signed in to MINO. chrome_open_real_profile is the
 * other door: it opens the user's actual profile window, which MINO can then
 * see and operate with the pc_screenshot / pc_click desktop tools.
 */
function realProfiles() {
  try {
    const file = join(process.env.LOCALAPPDATA ?? '', 'Google', 'Chrome', 'User Data', 'Local State')
    const cache = JSON.parse(readFileSync(file, 'utf8')).profile?.info_cache ?? {}
    return Object.entries(cache).map(([dir, p]) => ({ dir, name: p.name ?? dir, email: p.user_name ?? '' }))
  } catch {
    return []
  }
}

function findAccount(query) {
  const q = String(query ?? '').trim().toLowerCase()
  const all = realProfiles()
  return (
    all.find((p) => p.email.toLowerCase() === q || p.name.toLowerCase() === q) ??
    all.find((p) => p.email.toLowerCase().includes(q) || p.name.toLowerCase().includes(q)) ??
    null
  )
}

/** MINO's own profile directory for an account: stable, one per email. */
const minoProfileDir = (acct) => `MINO ${(acct.email || acct.name).replace(/[^A-Za-z0-9@._-]/g, '_')}`

function accountList() {
  const all = realProfiles()
  return all.length
    ? all.map((p) => `${p.name}${p.email ? ` <${p.email}>` : ''}`).join('; ')
    : 'no Chrome profiles found'
}

/** All page targets currently open in the MINO Chrome. */
async function targets() {
  const res = await fetch(`${ENDPOINT}/json/list`)
  if (!res.ok) throw new Error(`Chrome debug endpoint replied ${res.status}`)
  const list = await res.json()
  return (list ?? []).filter((t) => t.type === 'page')
}

/** A live CDP connection to one page target. */
class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl)
    this.nextId = 1
    this.pending = new Map()
    this.ready = new Promise((resolve, reject) => {
      this.ws.once('open', resolve)
      this.ws.once('error', reject)
    })
    this.ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString())
      if (!msg.id) return
      const waiter = this.pending.get(msg.id)
      if (!waiter) return
      this.pending.delete(msg.id)
      if (msg.error) waiter.reject(new Error(msg.error.message ?? 'CDP error'))
      else waiter.resolve(msg.result)
    })
  }

  async send(method, params = {}) {
    await this.ready
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${method} timed out`))
      }, CALL_TIMEOUT_MS)
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer)
          resolve(v)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        },
      })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  close() {
    try {
      this.ws.close()
    } catch {
      /* already closed */
    }
  }
}

const connections = new Map()

async function connect(targetId) {
  let conn = connections.get(targetId)
  if (conn) return conn
  const list = await targets()
  const target = list.find((t) => t.id === targetId)
  if (!target) throw new Error('That tab no longer exists.')
  conn = new Cdp(target.webSocketDebuggerUrl)
  connections.set(targetId, conn)
  return conn
}

/**
 * The user's accounts, as profiles of the MINO Chrome.
 *
 * Chrome 136+ refuses remote debugging on the user's everyday profiles (it is
 * how malware used to steal sessions), so MINO cannot drive those directly.
 * Instead the MINO Chrome carries one profile per account, named to match,
 * each signed in once by the user. They all live in one Chrome instance, so a
 * single debugging port reaches every account's tabs.
 *
 * Mapping (editable): .mino/chrome-accounts.json, { "Name": "Profile dir" }.
 */
const ACCOUNTS_FILE = join(ROOT, '.mino', 'chrome-accounts.json')
const DEFAULT_ACCOUNTS = {
  Straton: 'Default', Calvary: 'Profile 1', ELONIX: 'Profile 2', GOSHEN: 'Profile 3', miimi: 'Profile 4', NiaCare: 'Profile 5',
}

export function chromeAccounts() {
  try {
    return JSON.parse(readFileSync(ACCOUNTS_FILE, 'utf8'))
  } catch {
    try { writeFileSync(ACCOUNTS_FILE, JSON.stringify(DEFAULT_ACCOUNTS, null, 2)) } catch { /* use defaults in memory */ }
    return DEFAULT_ACCOUNTS
  }
}

function accountDir(account) {
  const map = chromeAccounts()
  const key = Object.keys(map).find((k) => k.toLowerCase() === String(account).trim().toLowerCase())
  if (!key) throw new Error(`No browser account named "${account}". Known: ${Object.keys(map).join(', ')}.`)
  return { name: key, dir: map[key] }
}

/** Open a URL in one account's profile and make that tab the active one. */
export async function openInAccount(account, url = 'https://mail.google.com/') {
  const { name, dir } = accountDir(account)
  await ensureBrowser()
  // A new profile gets its display name before Chrome first creates it.
  const prefs = join(PROFILE, dir, 'Preferences')
  if (!existsSync(prefs)) {
    await mkdir(join(PROFILE, dir), { recursive: true })
    writeFileSync(prefs, JSON.stringify({ profile: { name } }))
  }
  const before = new Set((await targets()).map((t) => t.id))
  // Same user-data-dir as the running instance, so Chrome hands this to it
  // and opens a window in that profile rather than starting a second browser.
  spawn(chromeExe(), [`--user-data-dir=${PROFILE}`, `--profile-directory=${dir}`, url], { detached: true, stdio: 'ignore' }).unref()
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 400))
    const fresh = (await targets()).find((t) => !before.has(t.id))
    if (fresh) {
      activeTab = fresh.id
      return { account: name, tab: fresh.id, url: fresh.url }
    }
  }
  throw new Error(`Chrome did not open a tab for ${name} in time.`)
}

/** Pick the tab to act on: the named one, the remembered one, or a fresh tab. */
let activeTab = null

async function resolveTab(given) {
  if (given !== undefined && given !== null && `${given}`.trim() !== '') return `${given}`
  if (activeTab) return activeTab
  const list = await targets()
  if (list.length) {
    activeTab = list[0].id
    return activeTab
  }
  // No page is open: create one.
  const res = await fetch(`${ENDPOINT}/json/new?about:blank`, { method: 'PUT' })
  const created = await res.json()
  activeTab = created.id
  return activeTab
}

/**
 * Collect the page's interactive elements as an accessibility-tree-like list.
 *
 * Runs inside the page and returns JSON. The same snippet is used by
 * chrome_read_page, chrome_find, and chrome_click, so the refs stay stable
 * between reading and acting — the model reads [ref_3], then clicks ref_3, and
 * the ordinal resolves to the same element both times.
 */
const COLLECT_JS = `(() => {
  const tags = ['a','button','input','select','textarea','summary','[role="button"]','[role="link"]','[role="tab"]','[role="menuitem"]','[role="checkbox"]','[role="radio"]','[role="textbox"]','[role="combobox"]','[contenteditable="true"]']
  const out = []
  const seen = new Set()
  for (const tag of tags) {
    for (const el of document.querySelectorAll(tag)) {
      if (seen.has(el)) continue
      seen.add(el)
      const r = el.getBoundingClientRect()
      if (r.width < 2 && r.height < 2) continue
      const text = (el.innerText || el.value || el.placeholder || el.getAttribute('aria-label') || '').trim().slice(0, 120)
      const href = el.getAttribute && el.getAttribute('href')
      out.push({
        ref: out.length,
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute && el.getAttribute('type') || '',
        role: el.getAttribute && el.getAttribute('role') || '',
        text,
        href: href && href.startsWith('http') ? href : '',
        x: Math.round(r.x + r.width / 2),
        y: Math.round(r.y + r.height / 2),
      })
    }
  }
  return JSON.stringify(out)
})()`

async function collectRefs(conn) {
  const { result } = await conn.send('Runtime.evaluate', { expression: COLLECT_JS, returnByValue: true })
  try {
    return JSON.parse(result.value ?? '[]')
  } catch {
    return []
  }
}

function renderTree(elements, filter) {
  const rows = []
  for (const el of elements) {
    const label = el.text || el.tag + (el.type ? ` (${el.type})` : '')
    if (filter === 'interactive' && !el.text && !el.href) continue
    if (filter === 'all' || filter === 'interactive') {
      rows.push(`[ref_${el.ref}] <${el.tag}> ${label}${el.href ? ` -> ${el.href}` : ''}`)
    }
  }
  return rows.length ? rows.join('\n') : 'No interactive elements found on this page.'
}

/** One page's text, for chrome_page_text. */
async function pageText(conn, maxChars) {
  const { result } = await conn.send('Runtime.evaluate', {
    expression: 'document.body ? document.body.innerText : ""',
    returnByValue: true,
  })
  const text = (result.value ?? '').replace(/\n{3,}/g, '\n\n').trim()
  return text.slice(0, maxChars ?? 30_000)
}

/**
 * The server. Same names and shapes the old extension driver used, so the
 * model's understanding of the tools does not have to change.
 *
 * @param {{ allowWrites: boolean }} options
 */
export function chromeServer({ allowWrites }) {
  const tools = [
    tool(
      'chrome_status',
      'Check whether the MINO browser is reachable and which tabs exist. Call this first if a browser action has just failed.',
      {},
      async () => {
        try {
          const list = await targets()
          return {
            content: [{
              type: 'text',
              text: list.length
                ? `MINO browser reachable. ${list.length} tab(s):\n${list.map((t) => `- ${t.url || '(blank)'} (id ${t.id})`).join('\n')}`
                : 'MINO browser reachable, with no tabs open yet.',
            }],
          }
        } catch (err) {
          return {
            content: [{
              type: 'text',
              text: `The MINO browser is not reachable: ${err.message}`,
            }],
          }
        }
      },
    ),

    tool(
      'chrome_account_open',
      `Open a page in one of the user's accounts and make that tab the one the other chrome_* tools act on. Each account is its own signed-in browser profile: ${Object.keys(chromeAccounts()).join(', ')}. Use it whenever the user names an account ("my Calvary email", "check GOSHEN's calendar"), or to reach an account's Gmail, Calendar, Drive or any site it is logged in to. If the page shows a sign-in screen, that account has not been signed in yet: tell the user to sign in once in the window that opened.`,
      {
        account: z.string().describe(`Account name: one of ${Object.keys(chromeAccounts()).join(', ')}.`),
        url: z.string().optional().describe('Page to open, e.g. https://mail.google.com/ (the default) or https://calendar.google.com/.'),
      },
      async ({ account, url }) => {
        const opened = await openInAccount(account, url || 'https://mail.google.com/')
        return { content: [{ type: 'text', text: `Opened ${opened.url} in the ${opened.account} account (tab ${opened.tab}); it is now the active tab.` }] }
      },
    ),

    tool(
      'chrome_tabs',
      'List the tabs open in the MINO browser, with their URLs and titles.',
      {},
      async () => {
        const list = await targets()
        return {
          content: [{
            type: 'text',
            text: list.length
              ? list.map((t) => `- ${t.title || '(no title)'} — ${t.url || '(blank)'} (id ${t.id})`).join('\n')
              : 'No tabs open.',
          }],
        }
      },
    ),

    tool(
      'chrome_navigate',
      'Open a URL in the MINO browser. The MINO profile is signed in separately, so sites the user logged into there are already signed in. This is the tool for mail, calendar, dashboards, and anything behind a login.',
      {
        url: z.string().describe('Absolute URL to open.'),
      },
      async ({ url }) => {
        await ensureBrowser()
        const tab = await resolveTab(undefined)
        const conn = await connect(tab)
        await conn.send('Page.navigate', { url })
        // Give the page a moment to load before the model reads it.
        await new Promise((r) => setTimeout(r, 1500))
        return { content: [{ type: 'text', text: `Opened ${url}.` }] }
      },
    ),

    tool(
      'chrome_read_page',
      'Read the interactive structure of the current page. Every element comes back tagged [ref_N]; those refs are what chrome_click and chrome_form_input take.',
      {
        filter: z.enum(['interactive', 'all']).optional().catch(undefined),
      },
      async ({ filter }) => {
        await ensureBrowser()
        const tab = await resolveTab(undefined)
        const conn = await connect(tab)
        const refs = await collectRefs(conn)
        return { content: [{ type: 'text', text: renderTree(refs, filter ?? 'interactive') }] }
      },
    ),

    tool(
      'chrome_page_text',
      'Get the visible text of the current page. The fastest way to answer "what does it say".',
      {
        max_chars: z.union([z.number(), z.string()]).optional().catch(undefined),
      },
      async ({ max_chars }) => {
        await ensureBrowser()
        const tab = await resolveTab(undefined)
        const conn = await connect(tab)
        return { content: [{ type: 'text', text: await pageText(conn, Number(max_chars) || undefined) }] }
      },
    ),

    tool(
      'chrome_find',
      'Find an element by describing it in plain words, e.g. "the search box". Returns its [ref_N] for clicking or typing into.',
      { query: z.string().describe('What to look for, described naturally.') },
      async ({ query }) => {
        await ensureBrowser()
        const tab = await resolveTab(undefined)
        const conn = await connect(tab)
        const refs = await collectRefs(conn)
        const q = query.toLowerCase()
        const hits = refs.filter(
          (el) => (el.text + ' ' + el.tag + ' ' + el.type).toLowerCase().includes(q),
        )
        return {
          content: [{
            type: 'text',
            text: hits.length
              ? renderTree(hits, 'all')
              : 'Nothing matched. Try chrome_read_page to see what is actually on the page.',
          }],
        }
      },
    ),

    tool(
      'chrome_screenshot',
      'Take a picture of what is in the MINO browser right now. Use it when the answer is visual.',
      {},
      async () => {
        await ensureBrowser()
        const tab = await resolveTab(undefined)
        const conn = await connect(tab)
        const { data } = await conn.send('Page.captureScreenshot', { format: 'png' })
        return {
          content: [{ type: 'image', data, mimeType: 'image/png' }],
        }
      },
    ),

    tool(
      'chrome_scroll',
      'Scroll the current page to bring more of it into view.',
      {
        direction: z.enum(['up', 'down']).optional().catch('down'),
        amount: z.union([z.number(), z.string()]).optional().catch(3),
      },
      async ({ direction, amount }) => {
        await ensureBrowser()
        const tab = await resolveTab(undefined)
        const conn = await connect(tab)
        const pixels = Number(amount ?? 3) * 300
        const delta = direction === 'up' ? -pixels : pixels
        await conn.send('Runtime.evaluate', {
          expression: `window.scrollBy(0, ${delta})`,
        })
        return { content: [{ type: 'text', text: `Scrolled ${direction}.` }] }
      },
    ),
  ]

  if (allowWrites) {
    tools.push(
      tool(
        'chrome_click',
        'Click an element on the page. Take the ref from chrome_read_page or chrome_find. Say what you are about to do before doing anything irreversible.',
        { ref: z.string().describe('A ref_N from chrome_read_page or chrome_find.') },
        async ({ ref }) => {
          await ensureBrowser()
          const tab = await resolveTab(undefined)
          const conn = await connect(tab)
          const index = Number(String(ref).replace(/^ref_/, ''))
          const refs = await collectRefs(conn)
          const el = refs[index]
          if (!el) return { isError: true, content: [{ type: 'text', text: `No element at ${ref}. Re-read the page first.` }] }
          // A real mouse event at the element's center, which pages like Gmail
          // actually respond to.
          await conn.send('Input.dispatchMouseEvent', {
            type: 'mousePressed', x: el.x, y: el.y, button: 'left', clickCount: 1,
          })
          await conn.send('Input.dispatchMouseEvent', {
            type: 'mouseReleased', x: el.x, y: el.y, button: 'left', clickCount: 1,
          })
          return { content: [{ type: 'text', text: `Clicked ${ref} (${el.tag}).` }] }
        },
      ),

      tool(
        'chrome_type',
        'Type text into whatever is focused in the browser. Click the field first.',
        { text: z.string().describe('The text to type.') },
        async ({ text }) => {
          await ensureBrowser()
          const tab = await resolveTab(undefined)
          const conn = await connect(tab)
          await conn.send('Input.insertText', { text })
          return { content: [{ type: 'text', text: 'Text entered.' }] }
        },
      ),

      tool(
        'chrome_key',
        'Press a key or chord in the browser, e.g. "Enter", "Escape", "Tab".',
        { key: z.string().describe('The key to press.') },
        async ({ key }) => {
          await ensureBrowser()
          const tab = await resolveTab(undefined)
          const conn = await connect(tab)
          const map = {
            enter: 'Enter', return: 'Enter', escape: 'Escape', esc: 'Escape',
            tab: 'Tab', space: ' ', up: 'ArrowUp', down: 'ArrowDown',
            left: 'ArrowLeft', right: 'ArrowRight',
            backspace: 'Backspace', delete: 'Delete', home: 'Home', end: 'End',
          }
          const k = map[String(key).toLowerCase()] ?? key
          await conn.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k })
          await conn.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k })
          return { content: [{ type: 'text', text: `Pressed ${key}.` }] }
        },
      ),

      tool(
        'chrome_form_input',
        'Set the value of a form field directly — more reliable than typing for selects, checkboxes and long values.',
        {
          ref: z.string().describe('A ref_N from chrome_read_page.'),
          value: z.string().describe('The value to set.'),
        },
        async ({ ref, value }) => {
          await ensureBrowser()
          const tab = await resolveTab(undefined)
          const conn = await connect(tab)
          const index = Number(String(ref).replace(/^ref_/, ''))
          const refs = await collectRefs(conn)
          const el = refs[index]
          if (!el) return { isError: true, content: [{ type: 'text', text: `No element at ${ref}. Re-read the page first.` }] }
          const escaped = JSON.stringify(value)
          await conn.send('Runtime.evaluate', {
            expression: `(() => {
              const candidates = [...document.querySelectorAll('input,select,textarea,[contenteditable="true"]')]
              const rects = candidates.map(c => { const r = c.getBoundingClientRect(); return {c, cx: r.x + r.width/2, cy: r.y + r.height/2} })
              const hit = rects.find(x => Math.abs(x.cx - ${el.x}) < 40 && Math.abs(x.cy - ${el.y}) < 40)
              if (!hit) return false
              const field = hit.c
              const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value') ||
                            Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')
              if (setter && setter.set) setter.set.call(field, ${escaped})
              else field.value = ${escaped}
              field.dispatchEvent(new Event('input', {bubbles:true}))
              field.dispatchEvent(new Event('change', {bubbles:true}))
              return true
            })()`,
            returnByValue: true,
          })
          return { content: [{ type: 'text', text: `Set ${ref} to the value.` }] }
        },
      ),

      tool(
        'chrome_new_tab',
        'Open a fresh blank tab in the MINO browser and work in it from now on.',
        {},
        async () => {
          await ensureBrowser()
          const res = await fetch(`${ENDPOINT}/json/new?about:blank`, { method: 'PUT' })
          const created = await res.json()
          activeTab = created.id
          return { content: [{ type: 'text', text: 'Opened a new tab.' }] }
        },
      ),

      tool(
        'chrome_use_account',
        `Switch the MINO browser to one of the user's Google/Chrome accounts and open a page as that account. Accounts: ${accountList()}. Each account has its own MINO profile; the first time, the page may ask the user to sign in once (tell them so), after which it stays signed in. Use for Gmail, Drive, YouTube, Calendar or any site "on my <name> account".`,
        {
          account: z.string().describe('Account name or email, e.g. "Calvary", "ELONIX" or "niacare46@gmail.com".'),
          url: z.string().optional().describe('Page to open, default https://mail.google.com.'),
        },
        async ({ account, url }) => {
          const acct = findAccount(account)
          if (!acct) return { isError: true, content: [{ type: 'text', text: `No account matches "${account}". Known: ${accountList()}.` }] }
          const target = url || 'https://mail.google.com'
          // Prefill the account on Google's own sign-in, so a first visit asks
          // only for the password (and 2FA) rather than which account.
          const open = acct.email && /google\.com|youtube\.com/.test(target)
            ? `https://accounts.google.com/AccountChooser?Email=${encodeURIComponent(acct.email)}&continue=${encodeURIComponent(target)}`
            : target
          const exe = chromeExe()
          if (!exe) return { isError: true, content: [{ type: 'text', text: 'Chrome is not installed.' }] }
          const before = launched ? new Set((await targets()).map((t) => t.id)) : new Set()
          const dir = minoProfileDir(acct)
          const args = [`--user-data-dir=${PROFILE}`, `--profile-directory=${dir}`, '--no-first-run', '--no-default-browser-check', open]
          if (!launched) args.unshift(`--remote-debugging-port=${PORT}`, '--remote-allow-origins=*')
          spawn(exe, args, { detached: true, stdio: 'ignore' }).unref()
          if (!launched) await ensureBrowser()
          // The running Chrome opens a new window for that profile; adopt it.
          const deadline = Date.now() + 15_000
          let fresh = null
          while (!fresh && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 400))
            fresh = (await targets().catch(() => [])).find((t) => !before.has(t.id) && t.url !== 'about:blank')
          }
          if (fresh) activeTab = fresh.id
          return {
            content: [{
              type: 'text',
              text: `Opened ${target} as ${acct.name}${acct.email ? ` <${acct.email}>` : ''} in its MINO profile${fresh ? '' : ' (window opened; tab not yet visible)'}. Read the page: if it shows a Google sign-in, ask the user to sign in once in that window.`,
            }],
          }
        },
      ),

      tool(
        'chrome_open_real_profile',
        `Open the user's own everyday Chrome window for one of their profiles (already signed in, with all their saves). MINO cannot read or click inside it through chrome_* tools; operate it with pc_screenshot and pc_click/pc_type_text. Accounts: ${accountList()}.`,
        {
          account: z.string().describe('Account name or email.'),
          url: z.string().optional().describe('Page to open in that profile.'),
        },
        async ({ account, url }) => {
          const acct = findAccount(account)
          if (!acct) return { isError: true, content: [{ type: 'text', text: `No account matches "${account}". Known: ${accountList()}.` }] }
          const exe = chromeExe()
          if (!exe) return { isError: true, content: [{ type: 'text', text: 'Chrome is not installed.' }] }
          spawn(exe, [`--profile-directory=${acct.dir}`, ...(url ? [url] : [])], { detached: true, stdio: 'ignore' }).unref()
          return { content: [{ type: 'text', text: `Opened ${acct.name}'s own Chrome window${url ? ` at ${url}` : ''}. Use pc_screenshot to see it.` }] }
        },
      ),

      tool(
        'chrome_close_tab',
        'Close a tab in the MINO browser.',
        { tabId: z.string().describe('The tab id, from chrome_tabs.') },
        async ({ tabId }) => {
          const res = await fetch(`${ENDPOINT}/json/close/${tabId}`, { method: 'GET' })
          await res.text()
          if (activeTab === tabId) activeTab = null
          return { content: [{ type: 'text', text: 'Tab closed.' }] }
        },
      ),
    )
  }

  return createSdkMcpServer({
    name: 'jarvis_chrome',
    version: '1.0.0',
    instructions:
      "The MINO browser: a dedicated Chrome profile that stays signed in to the user's mail, calendar, and dashboards. Use the chrome_* tools for anything that lives on a web page. Reading is free; acting on a page is not, so say what you are about to do before you click or send.",
    alwaysLoad: true,
    tools,
  })
}

/** Whether the MINO browser looks reachable, for the boot log. */
export async function chromeAvailable() {
  try {
    const res = await fetch(`${ENDPOINT}/json/version`)
    return res.ok
  } catch {
    return false
  }
}

/** Low-level access, for diagnostics and tests. */
export async function testNavigate(url) {
  await ensureBrowser()
  const tab = await resolveTab(undefined)
  const conn = await connect(tab)
  await conn.send('Page.navigate', { url })
  await new Promise((r) => setTimeout(r, 2000))
  return { ok: true, tab }
}

export async function testPageText() {
  const tab = await resolveTab(undefined)
  const conn = await connect(tab)
  return pageText(conn, 500)
}
