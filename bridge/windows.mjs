/**
 * MINO's small, local Windows control surface.
 *
 * The agent already has Claude Code's file and coding tools. These tools fill
 * the gap between editing a project and operating the desktop: launch a common
 * app, type into the window the user has focused, and press a safe key chord.
 * Phone Link (Microsoft Your Phone) and ADB/scrcpy give the same reach over
 * the paired Android phone — notifications, messages, calls, screen mirroring.
 * Nothing is networked; every action happens on this computer.
 */

import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { cpus, freemem, tmpdir, totalmem, uptime, userInfo } from 'node:os'
import { spawn } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { callUser } from './call-me.mjs'
import * as desktop from './desktop.mjs'
import { phoneAlert, connectedDevice, phoneDial, phoneVoiceCall, findContacts, phoneOpenApp } from './phone-alert.mjs'

const text = (t) => ({ content: [{ type: 'text', text: t }] })

/** A short pause and a fresh look, so the model sees what its action did. */
async function afterAction(message, look) {
  if (!look) return text(message)
  await new Promise((r) => setTimeout(r, 600))
  const shot = await desktop.screenshot()
  return {
    content: [
      { type: 'text', text: `${message} Screen now (${shot.width}x${shot.height}):` },
      { type: 'image', data: shot.data.toString('base64'), mimeType: 'image/png' },
    ],
  }
}

const PROJECT = join(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Where adb is.
 *
 * Not on PATH on a fresh Windows, and asking the user to install an SDK for
 * this is absurd — so scripts/get-adb.ps1 drops Google's platform-tools into
 * .mino/ and this prefers that copy over anything system-wide. A machine that
 * already has adb keeps using its own.
 */
const ADB = (() => {
  const bundled = join(PROJECT, '.mino', 'platform-tools', 'adb.exe')
  return existsSync(bundled) ? bundled : 'adb'
})()

const APPS = {
  notepad: 'notepad.exe',
  calculator: 'calc.exe',
  explorer: 'explorer.exe',
  chrome: 'chrome.exe',
  edge: 'msedge.exe',
  vscode: 'code.cmd',
  terminal: 'wt.exe',
  settings: 'ms-settings:',
  // Phone Link (Microsoft Your Phone) — opens the paired phone UI
  phone_link: 'ms-phone:',
}

const KEYS = {
  enter: '{ENTER}', escape: '{ESC}', tab: '{TAB}', space: ' ',
  up: '{UP}', down: '{DOWN}', left: '{LEFT}', right: '{RIGHT}',
  backspace: '{BACKSPACE}', delete: '{DELETE}', home: '{HOME}', end: '{END}',
  'ctrl+a': '^a', 'ctrl+c': '^c', 'ctrl+v': '^v', 'ctrl+s': '^s',
  'alt+tab': '%{TAB}',
}

function run(program, args = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { detached: true, stdio: 'ignore', windowsHide: true })
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
}

function runCapture(program, args = [], timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout?.on('data', d => stdout += d.toString())
    child.stderr?.on('data', d => stderr += d.toString())
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`Timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    child.once('error', err => { clearTimeout(timer); reject(err) })
    child.once('close', code => {
      clearTimeout(timer)
      if (code === 0) resolve(stdout.trim())
      else reject(new Error(stderr.trim() || `Exited with code ${code}`))
    })
  })
}

/**
 * The same, for output that is not text.
 *
 * A phone screenshot arrives as raw PNG bytes, and the string version above
 * would run them through a utf8 decode and a trim — which is a corrupted file,
 * not a screenshot. This one keeps the buffers.
 */
function runCaptureBuffer(program, args = [], timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const chunks = []
    let stderr = ''
    child.stdout?.on('data', (d) => chunks.push(d))
    child.stderr?.on('data', (d) => (stderr += d.toString()))
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`Timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    child.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve(Buffer.concat(chunks))
      else reject(new Error(stderr.trim() || `Exited with code ${code}`))
    })
  })
}

function sendKeys(keys) {
  const encoded = Buffer.from(keys, 'utf8').toString('base64')
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms",
    `$keys=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))`,
    '[Windows.Forms.SendKeys]::SendWait($keys)',
  ].join(';')
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script])
}

/** Check if ADB is available and a device is connected. */
async function adbAvailable() {
  // Also redials the remembered Wi-Fi address if the link has dropped.
  return Boolean(await connectedDevice())
}

/**
 * Run a shell command on the connected device.
 *
 * The whole command is one argument on purpose. Splitting it on spaces looks
 * equivalent and is not: `am start -a ... -d "https://x/a b"` would arrive at
 * the device in pieces, and adb already passes a single argument through to the
 * device shell intact.
 */
async function adbShell(cmd, timeoutMs = 20000) {
  // Named explicitly: plugged in, the phone is listed twice (USB and Wi-Fi)
  // and an unqualified command fails with "more than one device".
  const serial = await connectedDevice()
  return runCapture(ADB, [...(serial ? ['-s', serial] : []), 'shell', cmd], timeoutMs)
}

/** Run adb itself, for the commands that are not shell commands. */
async function adb(args, timeoutMs = 20000) {
  return runCapture(ADB, args, timeoutMs)
}

/** Open a URL on the phone. */
async function adbOpenUrl(url) {
  return adbShell(`am start -a android.intent.action.VIEW -d "${url}"`)
}

/** Send an SMS via ADB (requires default SMS app permission). */
async function adbSendSms(number, text) {
  const escaped = text.replace(/"/g, '\\"')
  return adbShell(
    `service call isms 7 i32 1 s16 "com.android.mms.service" s16 "${number}" s16 "null" s16 "${escaped}" s16 "null" s16 "null"`,
  )
}

/** Get recent notifications via ADB. */
async function adbNotifications() {
  return adbShell('dumpsys notification --noredact')
}

/**
 * Last `limit` rows of a content query.
 *
 * Sliced here rather than on the device. The device shell is toybox, and which
 * of its applets a given OEM build ships is not something to bet a tool on.
 */
async function contentRows(uri, projection, limit) {
  const out = await adbShell(`content query --uri ${uri} --projection ${projection}`)
  const rows = out.split('\n').filter((l) => l.includes('Row:'))
  return rows.slice(-Math.max(1, limit)).join('\n') || out
}

/** Start scrcpy for screen mirroring (non-blocking). */
async function startScrcpy() {
  return run('scrcpy', ['--no-audio', '--window-title', 'MINO Phone'])
}

/** Check if Phone Link protocol handler is available. */
async function phoneLinkAvailable() {
  // Asks the registry whether the ms-phone: protocol is registered. This used
  // to *launch* Phone Link to find out, so every status check opened the app.
  try {
    await runCapture('reg', ['query', 'HKCR\\ms-phone'], 5000)
    return true
  } catch {
    return false
  }
}

export function windowsServer({ allowWrites }) {
  const tools = [
    tool(
      'pc_status',
      'Read this Windows computer\'s basic status: signed-in user, CPU load, memory, and uptime.',
      {},
      async () => {
        const cores = cpus()
        const busy = cores.length
          ? Math.round(cores.reduce((sum, cpu) => {
              const total = Object.values(cpu.times).reduce((a, b) => a + b, 0)
              return sum + (total ? 1 - cpu.times.idle / total : 0)
            }, 0) / cores.length * 100)
          : 0
        const memoryUsed = Math.round((1 - freemem() / totalmem()) * 100)
        return { content: [{ type: 'text', text: JSON.stringify({
          user: userInfo().username,
          cpu_percent: busy,
          memory_percent: memoryUsed,
          uptime_minutes: Math.round(uptime() / 60),
        }) }] }
      },
    ),
    tool(
      'phone_status',
      'Check whether the phone is reachable over ADB or Phone Link, and show basic device info.',
      {},
      async () => {
        const adb = await adbAvailable()
        const link = await phoneLinkAvailable()
        const lines = [
          `Phone Link: ${link ? 'available' : 'not found'}`,
          adb ? null : 'ADB: no device attached',
        ]
        if (adb) {
          try {
            const model = await adbShell('getprop ro.product.model')
            const android = await adbShell('getprop ro.build.version.release')
            const battery = await adbShell('dumpsys battery | grep -i level')
            lines.push(`ADB: ${model} (Android ${android})`)
            if (battery) lines.push(`Battery: ${battery.replace(/.*level:\s*/i, '').trim()}%`)
          } catch {
            lines.push('ADB: connected')
          }
        }
        return { content: [{ type: 'text', text: lines.filter(Boolean).join('\n') }] }
      },
    ),
  ]

  if (allowWrites) {
    tools.push(
      tool(
        'pc_open_app',
        'Open a common Windows application on this computer.',
        { app: z.enum(['notepad', 'calculator', 'explorer', 'chrome', 'edge', 'vscode', 'terminal', 'settings', 'phone_link']) },
        async ({ app }) => {
          await run(APPS[app])
          return { content: [{ type: 'text', text: `${app} opened.` }] }
        },
      ),
      tool(
        'pc_type_text',
        'Type text into whichever Windows application is currently focused. Use only after the user has focused the intended app or after pc_open_app has opened it.',
        { text: z.string().min(1).max(4000) },
        async ({ text }) => {
          // Literal: SendKeys reads + ^ % ~ ( ) { } as commands otherwise, so
          // "1+1 (test)" used to arrive as a Shift chord and garbage.
          await desktop.typeText(text)
          return { content: [{ type: 'text', text: 'Text entered into the focused application.' }] }
        },
      ),
      tool(
        'pc_screenshot',
        'See the whole Windows desktop right now, as an image. Use it before clicking anything, to find where things are, and after acting, to check it worked. Coordinates for pc_click and the other mouse tools are pixels in this image.',
        {},
        async () => {
          const shot = await desktop.screenshot()
          return {
            content: [
              { type: 'text', text: `Desktop ${shot.width}x${shot.height} (real ${shot.realWidth}x${shot.realHeight}). Mouse at ${shot.cursor.x},${shot.cursor.y}.` },
              { type: 'image', data: shot.data.toString('base64'), mimeType: 'image/png' },
            ],
          }
        },
      ),
      tool(
        'pc_click',
        'Click at a point on the desktop, in pixels of the latest pc_screenshot. Left click by default; count 2 double-clicks. Returns a fresh screenshot unless look is false.',
        {
          x: z.number(), y: z.number(),
          button: z.enum(['left', 'right', 'middle']).optional(),
          count: z.number().int().min(1).max(3).optional(),
          look: z.boolean().optional(),
        },
        async ({ x, y, button, count, look }) => {
          await desktop.click({ x, y, button, count })
          return afterAction(`${count === 2 ? 'Double-clicked' : 'Clicked'} ${button ?? 'left'} at ${x},${y}.`, look !== false)
        },
      ),
      tool(
        'pc_drag',
        'Drag with the left mouse button from one point to another, in pixels of the latest pc_screenshot.',
        { fromX: z.number(), fromY: z.number(), toX: z.number(), toY: z.number() },
        async (args) => {
          await desktop.drag(args)
          return afterAction('Dragged.', true)
        },
      ),
      tool(
        'pc_scroll',
        'Scroll the mouse wheel, optionally over a point first. Positive amount scrolls up, negative down; one unit is one notch.',
        { amount: z.number(), x: z.number().optional(), y: z.number().optional() },
        async (args) => {
          await desktop.scroll(args)
          return afterAction(`Scrolled ${args.amount}.`, true)
        },
      ),
      tool(
        'pc_move_mouse',
        'Move the mouse pointer to a point, in pixels of the latest pc_screenshot, without clicking (for hover menus and tooltips).',
        { x: z.number(), y: z.number() },
        async (args) => {
          await desktop.moveMouse(args)
          return text('Moved.')
        },
      ),
      tool(
        'pc_keys',
        'Press any key or shortcut in the focused window, in SendKeys syntax: ^ is Ctrl, % is Alt, + is Shift, and named keys go in braces. Examples: "^c", "^+t", "%{F4}", "{ENTER}", "{TAB 3}", "^{ESC}", "{F5}". For plain text use pc_type_text.',
        { keys: z.string().min(1).max(200) },
        async ({ keys }) => {
          await desktop.sendKeys(keys)
          return text(`Pressed ${keys}.`)
        },
      ),
      tool(
        'pc_open',
        'Open anything Windows can start: an app by name or path (e.g. "spotify", "winword", "C:\\\\Program Files\\\\App\\\\app.exe"), a file, a folder, a URL, or a protocol like "ms-settings:display". Optional arguments for an executable.',
        { target: z.string().min(1), args: z.string().optional() },
        async ({ target, args }) => {
          await desktop.open(target, args)
          return text(`Opened ${target}.`)
        },
      ),
      tool(
        'pc_windows',
        'List the open windows: process name, process id, and title.',
        {},
        async () => text((await desktop.listWindows()) || 'No windows are open.'),
      ),
      tool(
        'pc_focus_window',
        'Bring an open window to the front, matched on part of its title or process name, so keys and typing go to it.',
        { match: z.string().min(1) },
        async ({ match }) => text(`Focused ${await desktop.focusWindow(match)}.`),
      ),
      tool(
        'pc_press_key',
        'Press a safe key or shortcut in the currently focused Windows application.',
        { key: z.enum(['enter', 'escape', 'tab', 'space', 'up', 'down', 'left', 'right', 'backspace', 'delete', 'home', 'end', 'ctrl+a', 'ctrl+c', 'ctrl+v', 'ctrl+s', 'alt+tab']) },
        async ({ key }) => {
          await sendKeys(KEYS[key])
          return { content: [{ type: 'text', text: `${key} pressed.` }] }
        },
      ),
      tool(
        'phone_open',
        'Open Phone Link (Microsoft Your Phone) on Windows to access the paired phone\'s notifications, messages, calls, and photos.',
        {},
        async () => {
          await run(APPS.phone_link)
          return { content: [{ type: 'text', text: 'Phone Link opened.' }] }
        },
      ),
      tool(
        'phone_alert',
        'Get the user\'s attention on their paired Android phone, for free: wakes it, raises the volume, vibrates, shows a notification, and speaks the message aloud on the phone in MINO\'s voice. Use for one-way messages: "let me know on my phone when it\'s done", "notify me", "remind me on my phone". For "call me" or "call me so we can talk" use phone_voice_call instead. One-way: it cannot hear a reply. Prefer it over call_user unless a spoken two-way answer is needed and call_user is set up.',
        { message: z.string().min(1).max(400).describe('What to tell the user, in one or two short sentences.') },
        async ({ message }) => text(await phoneAlert({ message })),
      ),
      tool(
        'call_user',
        'Place one paid Bland.ai phone call and wait for its answer. Use only when the user explicitly asked MINO to call them for a decision or at a milestone in this task. Never call for an ordinary task without asking first. Requires setup via scripts/setup-call-me.ps1.',
        {
          question: z.string().min(8).max(500).describe('The one short decision question to ask by phone.'),
          context: z.string().max(700).optional().describe('Brief context, only what the user needs to answer.'),
        },
        async (args) => ({ content: [{ type: 'text', text: await callUser(args) }] }),
      ),
      tool(
        'phone_adb_shell',
        'Run a shell command on the connected Android device via ADB. Use for anything not covered by the higher-level tools.',
        { command: z.string().describe('The shell command to run, e.g. "dumpsys battery" or "pm list packages".') },
        async ({ command }) => {
          if (!(await adbAvailable())) return { isError: true, content: [{ type: 'text', text: 'No authorized ADB device found. Enable USB debugging and authorize this computer.' }] }
          return { content: [{ type: 'text', text: await adbShell(command) }] }
        },
      ),
      tool(
        'phone_open_url',
        'Open a URL on the phone (launches the default browser or app for that link).',
        { url: z.string().url().describe('The URL to open on the phone.') },
        async ({ url }) => {
          if (!(await adbAvailable())) return { isError: true, content: [{ type: 'text', text: 'No authorized ADB device found.' }] }
          await adbOpenUrl(url)
          return { content: [{ type: 'text', text: `Opened ${url} on the phone.` }] }
        },
      ),
      tool(
        'phone_send_sms',
        'Send an SMS from the phone via ADB. Requires the default SMS app to accept the intent.',
        { number: z.string().describe('Recipient phone number in international format, e.g. +15551234567.'), text: z.string().describe('Message text.') },
        async ({ number, text }) => {
          if (!(await adbAvailable())) return { isError: true, content: [{ type: 'text', text: 'No authorized ADB device found.' }] }
          await adbSendSms(number, text)
          return { content: [{ type: 'text', text: `SMS sent to ${number}.` }] }
        },
      ),
      tool(
        'phone_call',
        'Place a real SIM call from the user\'s phone dialer to a contact name ("Francis", "Mum") or a number. Use when the user asks MINO to call someone. The user then talks to that person on the phone; MINO cannot speak inside the call. If several contacts match, ask which one.',
        { to: z.string().describe('Contact name as saved on the phone, or a phone number.') },
        async ({ to }) => ({ content: [{ type: 'text', text: await phoneDial({ to }) }] }),
      ),
      tool(
        'phone_voice_call',
        'Ring the user\'s own phone and open a live two-way MINO voice screen on it, so they can talk to MINO from the phone anywhere on the home Wi-Fi. Use when the user says "call me", "ring me so we can talk", "call my phone", or wants to continue the conversation from the phone. Free; not a SIM call.',
        { reason: z.string().optional().describe('Why MINO is calling, shown on the phone, e.g. "your download finished".') },
        async ({ reason }) => ({ content: [{ type: 'text', text: await phoneVoiceCall({ reason }) }] }),
      ),
      tool(
        'phone_open_app',
        'Open any app on the user\'s phone by name, e.g. "SimBanking", "WhatsApp", "M-Pesa", "YouTube". For banking or payment apps (CRDB SimBanking, M-Pesa…) only open them: never enter PINs, amounts, account numbers or confirm a transaction — the user does that themselves.',
        { name: z.string().describe('The app name as the user said it.') },
        async ({ name }) => ({ content: [{ type: 'text', text: await phoneOpenApp({ name }) }] }),
      ),
      tool(
        'phone_contacts',
        'Look up contacts saved on the user\'s phone by name; returns names and numbers.',
        { name: z.string().describe('Part of the contact name.') },
        async ({ name }) => {
          const rows = await findContacts(name)
          return { content: [{ type: 'text', text: rows.length ? rows.slice(0, 10).map((r) => `${r.name}: ${r.number}`).join('\n') : `No contact matches "${name}".` }] }
        },
      ),
      tool(
        'phone_notifications',
        'Read recent notifications from the phone via ADB. The whole notification service dump, which is long — read it and summarise rather than repeating it.',
        {},
        async () => {
          if (!(await adbAvailable())) return { isError: true, content: [{ type: 'text', text: 'No authorized ADB device found.' }] }
          return { content: [{ type: 'text', text: await adbNotifications() }] }
        },
      ),
      tool(
        'phone_sms_list',
        'Read recent SMS messages from the phone via ADB. Requires the device to grant the shell READ_SMS.',
        { limit: z.number().optional().catch(10).describe('Maximum messages to return.') },
        async ({ limit }) => {
          if (!(await adbAvailable())) return { isError: true, content: [{ type: 'text', text: 'No authorized ADB device found.' }] }
          return { content: [{ type: 'text', text: await contentRows('content://sms/inbox', 'address,body,date', limit ?? 10) }] }
        },
      ),
      tool(
        'phone_call_log',
        'Read recent call log from the phone via ADB. Requires the device to grant the shell READ_CALL_LOG.',
        { limit: z.number().optional().catch(10).describe('Maximum entries to return.') },
        async ({ limit }) => {
          if (!(await adbAvailable())) return { isError: true, content: [{ type: 'text', text: 'No authorized ADB device found.' }] }
          return { content: [{ type: 'text', text: await contentRows('content://call_log/calls', 'number,date,duration,type', limit ?? 10) }] }
        },
      ),
      tool(
        'phone_pair',
        'Pair with the phone for wireless ADB, using the six-digit code Android shows under Developer options > Wireless debugging. Needed once, after which the phone needs no cable.',
        {
          address: z.string().describe('The ip:port shown on the pairing screen, e.g. "192.168.0.42:37891".'),
          code: z.string().describe('The six-digit pairing code on that same screen.'),
        },
        async ({ address, code }) => {
          return { content: [{ type: 'text', text: await adb(['pair', address, code], 30000) }] }
        },
      ),
      tool(
        'phone_connect',
        'Connect to the phone over Wi-Fi for ADB, once it has been paired. The port is the one on the Wireless debugging screen, which changes when the phone reconnects.',
        { address: z.string().describe('The ip:port to connect to, e.g. 192.168.0.42:5555.') },
        async ({ address }) => {
          const out = await adb(['connect', address], 30000)
          return { content: [{ type: 'text', text: out }] }
        },
      ),
      tool(
        'phone_screenshot',
        'Take a screenshot of the phone and save it on this computer, then return the file path. Works over ADB alone, so it needs no codec on the phone and no scrcpy.',
        { path: z.string().optional().describe('Where to write the PNG. Defaults to a file in the system temp directory.') },
        async ({ path }) => {
          if (!(await adbAvailable())) return { isError: true, content: [{ type: 'text', text: 'No authorized ADB device found.' }] }
          const target = path || join(tmpdir(), `mino-phone-${Date.now()}.png`)
          const shot = await runCaptureBuffer(ADB, ['-s', await connectedDevice(), 'exec-out', 'screencap -p'], 30000)
          writeFileSync(target, shot)
          return { content: [{ type: 'text', text: target }] }
        },
      ),
      tool(
        'phone_mirror',
        'Start scrcpy to mirror the phone screen on this computer. Requires scrcpy installed and in PATH; without it, use phone_screenshot instead.',
        {},
        async () => {
          if (!(await adbAvailable())) return { isError: true, content: [{ type: 'text', text: 'No authorized ADB device found.' }] }
          await startScrcpy()
          return { content: [{ type: 'text', text: 'scrcpy started — phone screen is mirroring.' }] }
        },
      ),
    )
  }

  return createSdkMcpServer({
    name: 'mino_pc',
    version: '1.0.0',
    instructions: 'Local Windows and phone controls. pc_status and phone_status are read-only. The other tools act on the desktop or the attached phone and are enabled only when local write access is enabled. To operate any program: pc_open or pc_focus_window it, pc_screenshot to see it, then pc_click / pc_type_text / pc_keys / pc_scroll, checking the returned screenshot after each step. Prefer a shell command or a direct tool when one exists; use the mouse for what only a GUI can do.',
    alwaysLoad: true,
    tools,
  })
}
