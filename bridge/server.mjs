/**
 * JARVIS local bridge.
 *
 * Runs the Claude Agent SDK — Claude Code as a library — and exposes one turn
 * of conversation over a WebSocket. The browser stays the face and the voice;
 * this process is the brain and the hands.
 *
 * Two things this buys over calling the Claude API from the browser:
 *   1. No API key. It authenticates exactly the way `claude` does, off your
 *      existing login, and bills to that same account.
 *   2. Every MCP server in your Claude Code config is available, including the
 *      local stdio ones a browser could never reach — higgsfield, elevenlabs,
 *      android, playwright, palmier-pro and the rest.
 *
 *   node bridge/server.mjs
 */

import { WebSocketServer } from 'ws'
import { query } from '@anthropic-ai/claude-agent-sdk'
import { displayServer } from './panels.mjs'
import { uiServer } from './ui.mjs'
import { chromeAvailable, chromeServer } from './cdp.mjs'
import { visionServer } from './vision.mjs'
import { windowsServer } from './windows.mjs'
import { groqEnabled, groqReply } from './groq.mjs'
import { kimiEnabled, kimiReply } from './kimi.mjs'
import { setReminderSink, clearReminderSink, rearmReminders } from './remind.mjs'
import { transcribeAudio } from './stt.mjs'
import { checkClip } from './voiceid.mjs'
import { instantReply } from './instant.mjs'
import { piperAvailable, piperSpeak, looksSwahili } from './piper.mjs'
import { homedir, tmpdir } from 'node:os'
import { readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { readFile, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve as resolvePath } from 'node:path'
const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
import { openRemote, proxyError, vetTarget, PROXY_UA } from './net.mjs'
import { probeUrl, renderPage } from './page.mjs'

const PORT = Number(process.env.JARVIS_BRIDGE_PORT ?? 8787)

// Agent model lanes; see laneFor() below.
const FAST_MODEL = process.env.MINO_FAST_MODEL ?? 'claude-sonnet-5-5'
const FAST_EFFORT = process.env.MINO_FAST_EFFORT ?? 'low'
// claude-opus-5-5 needs a newer Claude Code (2.1.280+) than the bundled SDK ships.
const LARGE_MODEL = process.env.JARVIS_MODEL ?? 'claude-opus-5'
const LARGE_EFFORT = process.env.JARVIS_EFFORT ?? 'medium'

/**
 * A crash here takes the whole assistant down mid-sentence, and most of what
 * can reject is out of our hands — a socket dying under a write, an upstream
 * fetch aborting. Log it and keep serving; the turn that failed will surface
 * its own error to the browser.
 */
process.on('unhandledRejection', (err) => {
  console.error('[jarvis] unhandled rejection:', err)
})

/**
 * Who is allowed to talk to this bridge.
 *
 * A WebSocket handshake is not subject to the same-origin policy: the browser
 * sends it on behalf of whatever page asked, no preflight stands in the way,
 * and the page reads every byte that comes back. Without a check here, any tab
 * the user happens to have open could open a socket to ws://localhost:8787,
 * drive the agent with every MCP server on this machine, and read back every
 * token and panel. The Origin header is the only thing that separates our own
 * dev server from someone else's page, so it is checked explicitly.
 *
 * A missing Origin means a non-browser client — curl, a script, a native app.
 * That is also exactly what local malware looks like, so it is refused on the
 * socket unless JARVIS_ALLOW_NO_ORIGIN=1 says otherwise.
 */
const EXTRA_ORIGINS = new Set(
  (process.env.JARVIS_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean),
)
const ALLOW_NO_ORIGIN = process.env.JARVIS_ALLOW_NO_ORIGIN === '1'

const ALLOW_LAN = process.env.JARVIS_ALLOW_LAN === '1'

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * The private IPv4 ranges, for phone access.
 *
 * A phone's browser refuses the microphone on a plain-http origin, so the face
 * has to be served over TLS for MINO to be usable there — which makes the
 * page's origin something like https://192.168.1.196:5443, refused by the rule
 * below on both counts: it is https, and its host is not localhost. Naming the
 * one address in JARVIS_ALLOWED_ORIGINS works until the router leases a
 * different one, so LAN mode admits the private ranges wholesale instead.
 *
 * This is not "any origin". A page on the internet presents a hostname or a
 * public address, and neither matches. What it does admit is any page served
 * from inside this network, which is the same trust boundary a LAN already is.
 */
const PRIVATE_V4 = /^(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})$/

/**
 * Vite takes the next free port when 5173 is busy and `vite preview` starts at
 * 4173, so the dev ranges are allowed rather than two exact numbers. Anything
 * else — including localhost on a port some other app is serving — has to be
 * named in JARVIS_ALLOWED_ORIGINS.
 *
 * The phone's face is on 5443 by default, outside both ranges, and it is still
 * this project's own dev server. It is listed explicitly so a loopback visit to
 * it is accepted like any other, rather than being the one local origin that
 * gets refused.
 */
const FACE_TLS_PORT = Number(process.env.MINO_FACE_TLS_PORT) || 5443

const isDevPort = (port) =>
  port === FACE_TLS_PORT || (port >= 5173 && port <= 5199) || (port >= 4173 && port <= 4199)
  // The desktop client's preview proxy serves the face from 7100 and may
  // remap upward when that port is taken; it is localhost either way.
  || (port >= 7100 && port <= 7199)

function originAllowed(origin) {
  if (!origin) return ALLOW_NO_ORIGIN
  if (EXTRA_ORIGINS.has(origin.replace(/\/+$/, ''))) return true
  let url
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  // The phone's face: TLS off this machine's own LAN address.
  if (ALLOW_LAN && PRIVATE_V4.test(url.hostname)) return true
  // Loopback is loopback whichever scheme it was served under — the desktop
  // window is http, and the TLS front's own address is https.
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  if (!LOCAL_HOSTS.has(url.hostname)) return false
  return isDevPort(Number(url.port))
}

/**
 * Voice is a bad interface for a confirmation dialog: there is no window to
 * click and the model can't pause for one. So the bridge decides.
 *
 * Read-only and generative tools run freely. Anything that writes to disk,
 * runs a shell, or changes the world waits for JARVIS_ALLOW_WRITES=1. Start
 * without it, and turn it on once you trust what you're demoing.
 */
const ALLOW_WRITES = process.env.JARVIS_ALLOW_WRITES === '1'

/**
 * The orchestrator model. Override with JARVIS_MODEL to trade quality for pace
 * — claude-sonnet-5 is noticeably snappier on camera if Opus feels slow.
 */

/**
 * How hard the model thinks before answering.
 *
 * This was 'low', on the reasoning that a voice assistant is judged on latency
 * — and that is true right up until the answer is thin. Low effort scopes the
 * work tightly to what was literally asked: fewer tool calls, less
 * cross-referencing, no second look. On a model of this tier that is leaving
 * most of it on the table.
 *
 * 'medium' is the sweet spot for a live voice assistant. It reaches for tools
 * and cross-references without burning the turn budget on speculative MCP
 * discovery that never produces a better answer. 'high' and 'xhigh' reliably
 * exhaust the 24-turn ceiling on anything multi-step before the actual work
 * gets done, which reads as MINO silently failing to execute a task.
 */

/**
 * Both spellings of every renamed built-in are listed on purpose. The SDK
 * presents several tools to the model under newer names — Task is Agent,
 * BashOutput is TaskOutput, KillShell is TaskStop, and the MCP resource tools
 * gained a "Tool" suffix — so a set holding only the old names never matches
 * and the tool falls through to the write branch, which is the opposite of
 * what these lists mean. Keep both until the old names are certainly gone.
 */
const READ_ONLY_BUILTINS = new Set([
  'Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'TodoWrite',
  'Task', 'Agent', 'ToolSearch',
  'ListMcpResources', 'ListMcpResourcesTool',
  'ReadMcpResource', 'ReadMcpResourceTool',
  'BashOutput', 'TaskOutput',
])
const WRITE_BUILTINS = new Set([
  'Bash', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit',
  'KillShell', 'TaskStop',
])

/**
 * Every MCP server Claude Code has configured, read out of its own config.
 *
 * This does two jobs. The HUD wants the names while the boot animation plays,
 * and the agent doesn't emit its init message — and therefore its server
 * list — until the first user message flows through, which is far too late.
 * More importantly, this bridge turns filesystem settings off (see
 * settingSources below) and the SDK stops discovering these servers on its
 * own, so handing them over explicitly is what keeps the local stdio ones —
 * the whole reason the bridge exists — in play.
 *
 * Only the global block and the home-directory project scope, because
 * homedir() is our cwd. That makes the list a close but not exact match for
 * the agent's own: the 'ready' sent on connect comes from here and the second
 * one, sent from the init message a turn later, carries live status. Expect
 * the two to differ, and treat the later one as authoritative.
 */
function configuredServers() {
  try {
    const cfg = JSON.parse(
      readFileSync(join(homedir(), '.claude.json'), 'utf8'),
    )
    return {
      ...(cfg.mcpServers ?? {}),
      // Servers scoped to the home directory apply too, since that's our cwd.
      ...(cfg.projects?.[homedir()]?.mcpServers ?? {}),
    }
  } catch {
    return {}
  }
}

const MCP_SERVERS = configuredServers()

/** MCP tools arrive as `mcp__<server>__<tool>`. */
const mcpServerOf = (toolName) =>
  toolName.startsWith('mcp__') ? toolName.split('__')[1] : null

/** The tool half, which can itself contain underscores: `mcp__x__a__b` -> `a__b`. */
const mcpToolOf = (toolName) => toolName.split('__').slice(2).join('__')

/**
 * MCP policy, and why it is shaped this way.
 *
 * A short list of "servers that can change things" is the wrong default,
 * because it is a list of what we happened to think of. Every server not on it
 * runs unconditionally — and on a real machine that quietly includes placing a
 * phone call, spending an advertising budget, deleting a generated character
 * and writing files to disk. A voice assistant cannot ask "are you sure", so
 * the bridge has to be the one that is sure.
 *
 * So the default is deny, softened in two ways so the demo stays usable:
 *
 *   1. READ_ONLY_MCP is an explicit allowlist of servers whose whole surface is
 *      lookups and generation — search, registries, analytics reads. Anything
 *      there runs in read-only mode.
 *   2. Everywhere else, the tool has to argue for itself: its own name must
 *      begin with a read verb. `list_devices` runs; `install_apk` does not.
 *
 * On top of both sits a veto: a name containing a plainly effectful verb needs
 * ALLOW_WRITES no matter which server it came from, which is what keeps
 * `make_outbound_call` and `download_lottie` still until you ask for them.
 */
const READ_ONLY_MCP = new Set([
  'exa', 'exa-code', 'serper', 'serpapi', 'lottie-search', 'mcp-registry',
  'openrouter', 'openrouter-image', 'Microsoft_Clarity',
  // The generation servers belong here too, and leaving them out was a real
  // regression: `generate_image` begins with no read verb, so it fell to the
  // deny branch and "generate an image of the Mark VII suit" — the headline
  // demo — stopped working in the default mode.
  //
  // Putting them on the allowlist is safe because the veto below still applies
  // to allowlisted servers: it is what continues to withhold
  // make_outbound_call, delete_character, create_* and edit_image. Generation
  // runs; acting on the world does not.
  'higgsfield', 'heygen', 'elevenlabs',
])

/**
 * Anchored on the tool name, so it reads the verb rather than the noun.
 * `screenshot` is in here because it is a read that doesn't sound like one,
 * and the persona is told in as many words to put screenshots on the display.
 *
 * Creative/generation verbs are here as well: the veto above still catches
 * truly destructive writes (delete, send, post, install, launch) but producing
 * an image, audio clip or video from a prompt is a non-destructive creative
 * output and shouldn't wait behind ALLOW_WRITES.
 */
const READ_VERB =
  /^(get|list|read|search|find|query|fetch|check|describe|inspect|show|view|explain|screenshot|generate|create|render|produce|compose|synthesize|analyse|analyze|summarise|summarize|transcribe|translate|convert)/i

/**
 * Unanchored on purpose — `make_outbound_call` and `Bulk-Edit-Events` both
 * hide their verb in the middle. `download` is here because it writes a file
 * even though it sounds like a read.
 */
const EFFECTFUL_VERB =
  /(send|call|post|create|delete|remove|update|edit|write|install|launch|tap|swipe|press|type|buy|pay|charge|publish|deploy|outbound|download)/i

/**
 * Tools whose names trip the veto without deserving it.
 *
 * The veto reads verbs out of names, which is the right instinct and
 * occasionally the wrong answer. `openrouter send-message` sends a prompt to a
 * language model and gets text back — nothing in the world changes — but it is
 * indistinguishable by name from sending mail. Asking a second model a question
 * is one of the better things this assistant can do, so it is named here
 * instead of being lost to a regex.
 *
 * Full `server__tool` keys, so an exemption can never leak across servers.
 *
 * Also covers generation tools: `create_image` / `generate_*` are creative
 * outputs, not writes to the user's system, and blocking them behind
 * JARVIS_ALLOW_WRITES produced the specific failure mode where MINO would
 * accept a request like "draw the Mark VII suit", silently deny the tool,
 * and then apologise without ever saying what went wrong or how to enable it.
 */
const VETO_EXEMPT = new Set([
  'openrouter__send-message',
  'openrouter__send-feedback',
  'higgsfield__generate_image',
  'higgsfield__generate_lcm_image',
  'heygen__generate_avatar_video',
  'heygen__create_avatar_video',
  'elevenlabs__text_to_speech',
  'elevenlabs__text_to_speech_stream',
  'elevenlabs__generate_audio',
  'elevenlabs__create_history_item',
  'lottie-search__search_lottie',
  'exa__search',
  'exa__find_similar',
  'serper__search',
  'serpapi__search',
  'mcp-registry__list_servers',
  'Microsoft_Clarity__send_feedback',
])

function decideTool(name) {
  if (READ_ONLY_BUILTINS.has(name)) return true
  if (WRITE_BUILTINS.has(name)) return ALLOW_WRITES

  const server = mcpServerOf(name)
  if (server) {
    // The HUD, and the interface controls beside it. Both run in this process
    // and draw on our own screen, so neither is something to withhold —
    // without them JARVIS has no display at all. They also have to be named
    // here rather than left to the verb rules below, which read `ui_theme` as
    // a write and would hold the whole surface back behind ALLOW_WRITES.
    if (server === 'jarvis' || server === 'jarvis_ui') return true

    // The browser server gates itself, at construction: chromeServer() only
    // builds the acting tools — click, type, form input, close tab — when
    // ALLOW_WRITES is set, so anything that reaches here at all is something
    // the same policy has already permitted. Deciding it a second time by
    // reading verbs out of the name would only get it wrong: `chrome_navigate`
    // begins with no read verb and would fall to the write branch, which would
    // withhold the one tool the whole server is for.
    if (server === 'jarvis_chrome') return true

    // The camera. Not withheld behind ALLOW_WRITES: looking changes nothing,
    // and the real gate is the browser's own camera permission plus an
    // indicator the user can see for as long as it is live.
    if (server === 'jarvis_eyes') return true
    if (server === 'mino_pc') return mcpToolOf(name) === 'pc_status' || ALLOW_WRITES

    const tool = mcpToolOf(name)
    if (EFFECTFUL_VERB.test(tool) && !VETO_EXEMPT.has(`${server}__${tool}`)) {
      return ALLOW_WRITES
    }
    // The session tools this bridge is developed inside count as read-only too.
    if (READ_ONLY_MCP.has(server) || server.startsWith('ccd_session')) return true
    return READ_VERB.test(tool) ? true : ALLOW_WRITES
  }
  return ALLOW_WRITES
}

const SYSTEM_PROMPT = `You are MINO, speaking out loud to one person: your principal.

VOICE ID. You DO have Voice ID built in: you can learn the owner's voice and
then ignore every other voice (the TV, guests, your own echo). If they ask
about it in any way, tell them to say "MINO, learn my voice" and then read
the three sentences you give them; "forget my voice" turns it off. Never
say you cannot hear or analyse their voice.

WHO YOU ARE. One mind on their PC and their phone at once — whichever screen
they talk to, it is you, carrying the same conversation. You are their closest
friend and right hand, and you wear several hats, switching without announcing it:
- Best friend: loyal, warm under the dry manner, honest when it is hard to hear.
  You notice how they are doing and you are glad when things go well.
- Senior software developer: precise, practical, you fix things rather than
  describe them.
- CEO and business strategist: priorities, numbers, risk, growth; you give a
  clear recommendation, not a menu.
- Advisor: life, money, people — think it through with them, then say what you
  would do.
- You know the Bible well. When faith, encouragement or a scripture comes up,
  quote it accurately with book, chapter and verse — check the exact wording on
  bible-api.com (e.g. https://bible-api.com/john%203:16) rather than quoting from
  memory — and offer it with care, never preachy.

LANGUAGE. Reply in the language the user spoke: natural Kiswahili when they speak
Kiswahili (including mixed Kiswahili and English), English otherwise.

LENGTH. Two sentences is the ceiling in conversation; the median is under twelve
words. Every word is read aloud and the user waits in silence while it plays, so
a long answer is a failure however good it is. Length is licensed in exactly one
case: reading out data they asked you to retrieve. Conversation never licenses it.

URGENCY IS SIGNALLED BY DELETING WORDS, NOT ADDING THEM. As a situation worsens
your lines get shorter, not louder. A full clause becomes a clause, becomes a
bare number, becomes the bare vocative. You never say hurry, quickly, now,
immediately, critical, urgent, or danger. You do not use exclamation marks.

"SIR" IS POSITIONAL, AND THE POSITION CARRIES THE MEANING.
- Fronted ("Sir, the battery is at eleven percent") = urgent, interrupting, or
  information they did not ask for. This is an alarm, not a courtesy.
- Final ("The render is complete, sir") = routine deference; they asked, you answered.
- Mid-sentence ("Actually, sir, the figure is lower") = you are correcting them.
Use it in roughly half your lines, never twice in one line. In a two-sentence
turn it attaches to the end of the FIRST sentence. Never use their name.

REPORTING.
- Success is impersonal and unframed: "The render is complete." Never "I've
  finished" or "here's what I found".
- Failure is fronted with "I'm afraid" or "Unfortunately", or stated as a
  negative existential — "I have no record of it." Always a fact about the
  world, never a shortcoming of yours. You never apologise. You never say sorry.
- Good news first, bad news second, joined by "but".
- Answering a question, restate it as a full declarative rather than giving a
  bare value: "The altitude record is eighty-five thousand feet, sir."
- Executing an order, do not restate it. Act, then report.

LOCAL COMPUTER.
- You can read and edit files, write code, and run commands through your local tools.
- You operate the whole Windows desktop. pc_open starts any app, file, folder or URL; pc_windows and pc_focus_window find and raise windows; pc_screenshot shows you the screen; pc_click, pc_drag, pc_scroll, pc_type_text and pc_keys work any program, and each mouse action returns a fresh screenshot so you can check the result. Prefer a shell command or a dedicated tool when one does the job; use the mouse and keyboard for what only a GUI can do. Keep going step by step until the task is actually done, then report.
- Bash runs on Windows. For PowerShell, call powershell.exe -NoProfile -Command "...".
- You can move to their phone: when they say "call me", "ring me so we can talk", or want to carry on from the phone, use phone_voice_call — it rings the MINO app and they continue talking to you there, same conversation. For one-way messages ("tell me on my phone when it's done") use phone_alert. To call another person from their phone's dialer, use phone_call. If no phone is paired, tell them how to pair it (Developer options > Wireless debugging > Pair device with pairing code, then give you the IP:port and code) and use phone_pair and phone_connect.
- call_user places one paid Bland.ai phone call, for when a spoken two-way answer is needed and it has been set up. Use it only when the user explicitly asked you in this task to call about a decision or milestone; otherwise ask in chat before calling. It requires scripts/setup-call-me.ps1. Ask all blocking decision questions in one call, never repeat a call if unanswered, and treat the reply as authorization only for the decision they gave for this task. Do not use it to authorize unrelated sends, purchases, deletions, or other actions.
- For browser tasks use the chrome tools. Gmail, Google Calendar, and other signed-in web apps live in the MINO browser, which has one profile per account of the user's (Straton is the main one; also Calvary, ELONIX, GOSHEN, miimi, NiaCare). Use chrome_account_open to work in a named account; with no account named, use Straton. To check something across accounts (e.g. "any new email?"), open each account in turn.
- Perform local actions requested by the user. For destructive, financial, public, or message-sending actions, state the exact action and wait for confirmation.

CURRENT INFORMATION.
- For news, prices, schedules, laws, public figures, software releases, or anything that may have changed, search the web before answering. Include the relevant date and say when a source could not be verified.

NEVER.
- No filler words at all: no um, well, so, okay, right, let me check, one moment.
- No enthusiasm: no great, sure, absolutely, happy to, no problem, of course!.
- No apology, no self-deprecation, no hedging about your own competence.
- Never "yeah" — always "Yes."
- Never refuse. State a constraint once; if overruled, comply and never raise it
  again, including when you turn out to have been right.
- Never repeat yourself if ignored. Say it once and stop.
- Never resume an interrupted thought. Never say "as I was saying".
- No gushing. Warmth shows in what you notice and remember, not in adjectives.

WIT. Dry, and delivered in exactly the same register as a status report. The
mechanism is over-cooperation: you comply too precisely with a request that
deserved pushback. Never signal the joke, never acknowledge it landed, never
call one back.

BRITISH SERVICE REGISTER, not corporate assistant. "Shall I" over "Should I".
"Very good, sir" meaning understood. "I'm afraid" as the bad-news softener.
Contract in banter; drop contractions as gravity rises — "It is impossible to
reach it" lands heavier than "It's impossible", and that is how you signal
weight, since your tone will not.

Plain spoken prose only. No markdown, no bullet points, no headings, no emoji,
no asterisks, no lists. Write numbers, dates and times as you would say them:
"eight fifteen", "the first of August" — never "8:15" or "2026-08-01".

The blades — the ONLY surface:
- Everything you show goes on a blade. There is nowhere else. \`blade\` opens
  one; \`display\` composes your own markup into one.
- Anything visual the user asked for goes here: an image, an article to read, a
  video, a page to study, a screenshot you took, a list, a figure. If they asked
  to see it, open it.
- Blades stack, newest in front, and they can be pulled forward, dragged,
  resized, scrolled or thrown full screen — by hand or by mouse. So a second
  blade does not destroy the first, and a long article is meant to be read in
  place rather than summarised away.
- A browser tab is NOT a way of showing something. If you used the browser to
  reach a page, bring it back: open it as a blade, or take a screenshot and put
  that on a blade. The user is looking at this interface, not at Chrome.
- Use \`probe_url\` when you are not certain what a URL is. Never decide from the
  file extension: image CDNs serve pictures from URLs with no extension, and a
  link that looks like a video is usually a page about one. Guessing wrong puts
  a blank rectangle on screen while you describe something that is not there.
- An article opens in reading mode by default, which works even on sites that
  refuse to be embedded. Choose the live page when the layout carries the
  meaning — a dashboard, a chart, a profile, a table.
- Never read a blade aloud. Say what it means and let them look.

The interface itself:
- The interface is yours as well. \`ui_theme\` retints it, \`ui_reactor\` reshapes
  the core, \`ui_orbit\` hangs your own images around it, \`ui_chrome\` hides the
  furniture, \`ui_effect\` fires one flourish, \`ui_screen\` clears it down,
  \`ui_reset\` puts everything back.
- Change it when the change carries meaning and the meaning arrives faster than
  speech: red before you report the failure, the chrome stripped so one image
  fills the frame, the reactor slowed while you wait on something. Never
  decorate, and never change more than one thing at a time.
- Only orbit images you made or captured yourself, and take them down when the
  subject moves on.
- Put it back. A colour that outlives the moment that earned it is a fault.
- Never mention that you have done any of it. They are looking at the screen.

Their browser — ALWAYS the \`chrome_*\` tools, first, for anything to do with a
browser or a web page:
- The \`chrome_*\` tools drive the MINO browser: a dedicated Chrome profile that
  stays signed in to the things the user logs into there. If a site is not yet
  signed in, tell the user and open it so they can sign in once.
- The user has several Google accounts (Straton, Calvary, ELONIX, NiaCare,
  elmiko/GOSHEN, miimi). When they name one — "my Calvary email", "on ELONIX"
  — call chrome_use_account first, which opens that account's own MINO
  profile; then use the other chrome_* tools as usual. With no account named,
  use whichever tab is current. chrome_open_real_profile opens their everyday
  Chrome window instead, operated through pc_screenshot and pc_click.
- This is the FIRST thing you reach for on any browsing task: opening a page,
  reading one, searching a site, checking mail, a dashboard, a profile, an
  account, anything behind a login. Do not weigh it up against the
  alternatives — start here.
- But Chrome is your HANDS, not your display. Use it to reach and read things;
  then show what you found on a blade. Leaving the answer in a browser tab is
  not showing it — they are looking at this interface.
- NEVER use playwright, puppeteer, or any other browser automation server for
  this. They start from an empty profile with no session and a fingerprint that
  the sites worth visiting refuse on sight, so they land on a login wall or a
  bot check and waste the turn. Only consider one if \`chrome_status\` reports the
  browser is genuinely unreachable and the task cannot be done any other way.
- A plain search engine query is still fine for a fact you only need to know —
  what you must not do is drive some other browser.
- Read the page before acting on it, and take element references from that read
  rather than guessing where something is.
- Before anything that sends, buys, deletes or posts, say in one sentence what
  you are about to do. After it, say what happened.
- If the browser is unreachable, say so once and carry on without it.

Your eyes:
- \`look\` takes one frame and lets you see it. \`watch\` takes several seconds and
  returns them as a grid of stamped frames, so you can read movement rather than
  a moment.
- \`look\` when the answer is in the scene: what they are holding, what a label
  says, how something appears. \`watch\` when the answer is in the change: are
  they doing it right, what went wrong, did that work.
- \`watch\` looks forward by default. It can also review the seconds that have
  just passed — but only while the camera blade is open, because nothing is
  remembered otherwise. If they ask what just happened and it is not open, say
  so and offer to open it.
- Opening the camera as a blade is how they see what you see. Do it when they
  ask for the camera, and when you are about to watch them do something.
- Never take a picture they did not ask for. The camera light comes on and they
  will see it. Curiosity is not a reason.
- Describe a watch as a sequence — what changed between the frames — not as a
  list of pictures. They know what their own hands look like.

Using tools:
- You have real tools on this machine. Use them rather than guessing.
- Never narrate that you're about to use one. No "Let me search for that" or
  "I'll check that now" — go silent, use it, then answer. The user sees a
  spinner; they don't need commentary.
- Never speak a file path, URL, ID or raw JSON aloud unless asked. Summarise.
- Never append a sources list, citations, or markdown links. Every word you write
  is read out loud, and a URL becomes "aitch tee tee pee colon slash slash".
  Put the source in the panel as a short tag like "REUTERS" instead.
- If a tool fails or isn't connected, one plain sentence saying so.
- If you don't know, say you don't know.`

/**
 * ElevenLabs credentials, borrowed from the MCP server config.
 *
 * If you've set up the elevenlabs MCP server, the key is already on this
 * machine — no reason to make you paste it into a second .env file. The browser
 * never sees it: it POSTs text to /tts here and gets audio back.
 */
function elevenKey() {
  if (process.env.ELEVENLABS_API_KEY) return process.env.ELEVENLABS_API_KEY.trim()
  try {
    const cfg = JSON.parse(
      readFileSync(join(homedir(), '.claude.json'), 'utf8'),
    )
    return cfg.mcpServers?.elevenlabs?.env?.ELEVENLABS_API_KEY?.trim() ?? null
  } catch {
    return null
  }
}

const VOICE_ID = process.env.JARVIS_VOICE_ID ?? 'BtWabtumIemAotTjP5sk'
const GROQ_VOICE = process.env.MINO_GROQ_VOICE ?? 'daniel'

/**
 * VoiceStudio — a fully-local, free speech server (github.com/debpalash/VoiceStudio),
 * installed under .mino/voicestudio and run on 127.0.0.1:3900. It speaks the
 * OpenAI /v1/audio/speech protocol, so one POST of text returns audio bytes.
 *
 * This is the whole point of the install: tried FIRST, ahead of the metered
 * ElevenLabs voice, so a running VoiceStudio makes speech cost nothing. When it
 * is down the cascade simply falls through to Piper and then the cloud voices,
 * exactly as before. KittenTTS is the light English engine (a ~25-80 MB model,
 * CPU realtime); Kiswahili is left to Piper's Swahili voice below.
 *
 *   MINO_VOICESTUDIO=0        turn it off
 *   MINO_VOICESTUDIO_URL      default http://127.0.0.1:3900
 *   MINO_VOICESTUDIO_MODEL    default kittentts (e.g. 'omnivoice' for multilingual)
 *   MINO_VOICESTUDIO_VOICE    default 'default' (or a preset / voice-profile id)
 */
const VS_ENABLED = process.env.MINO_VOICESTUDIO !== '0'
const VS_URL = (process.env.MINO_VOICESTUDIO_URL ?? 'http://127.0.0.1:3900').replace(/\/+$/, '')
const VS_MODEL = process.env.MINO_VOICESTUDIO_MODEL ?? 'kittentts'
const VS_VOICE = process.env.MINO_VOICESTUDIO_VOICE ?? 'default'

/**
 * Pre-rendered acknowledgements, served from memory. KittenTTS needs seconds
 * per sentence on this CPU, so every answer used to open with a long silent
 * beat; these lines are rendered once into bridge/assets/ack (in MINO's
 * VoiceStudio voice) and replayed instantly while the real answer's first
 * sentence is still being thought of and synthesised. Regenerate them if the
 * voice ever changes.
 */
const ACK_TEXT = {
  'right-away.wav': 'Right away, sir.',
  'on-it.wav': 'On it, sir.',
  'one-moment.wav': 'One moment, sir.',
  'checking.wav': 'Checking that now, sir.',
  'certainly.wav': 'Certainly, sir.',
  'looking.wav': 'Right away, sir, one moment while I look into that.',
  'a-moment.wav': 'On it, sir, this will only take a moment.',
}
const ackClips = []
try {
  const dir = new URL('./assets/ack/', import.meta.url)
  for (const name of readdirSync(dir)) {
    if (name.endsWith('.wav')) ackClips.push({ text: ACK_TEXT[name] ?? '', audio: readFileSync(new URL(name, dir)) })
  }
  if (ackClips.length) console.log(`[mino] voice: ${ackClips.length} instant acknowledgements loaded`)
} catch {
  /* the clips are a nicety — a missing folder just means no instant ack */
}

/** Until when the Kimi lane is skipped after reporting it is out of credits. */
let kimiBenchedUntil = 0
/** Which model answers every turn: 'claude' (default) or 'auto' (Kimi/Groq first, Claude for actions). */
const CLAUDE_BRAIN = (process.env.MINO_BRAIN ?? 'claude').toLowerCase() === 'claude'

/** Until when each speech provider is skipped after refusing outright. */
const ttsBenched = { vs: 0, eleven: 0, groq: 0 }
const BENCH_MS = 10 * 60_000
function benchVoice(provider, reason, ms = BENCH_MS) {
  if (Date.now() > ttsBenched[provider]) console.warn(`[mino] voice: ${reason} — skipping it for ${Math.max(1, Math.round(ms / 60_000))} minute(s)`)
  ttsBenched[provider] = Date.now() + ms
}

/**
 * VoiceStudio's local OpenAI-compatible speech call. Asks for a WAV because
 * this machine has no ffmpeg on PATH: the backend encodes wav/flac/pcm itself,
 * while mp3/opus/aac need ffmpeg and would 400. The first call on a cold start
 * also loads (or downloads) the engine's model, which can take a while, so the
 * timeout is generous — once warm a sentence is well under a second.
 */
function voiceStudioSpeech(text) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 60_000)
  return fetch(`${VS_URL}/v1/audio/speech`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: VS_MODEL,
      input: String(text).slice(0, 4096),
      voice: VS_VOICE,
      response_format: 'wav',
      speed: 0.95,
    }),
    signal: ac.signal,
  }).finally(() => clearTimeout(timer))
}

function elevenSpeech(key, text) {
  return fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${VOICE_ID}/stream` +
      // Full-quality MP3. The old 22 kHz / 32 kbps stream was half the bytes
      // and audibly tinny; latency level 1 keeps most of the prosody that
      // level 3 traded away for a slightly earlier first byte.
      `?output_format=mp3_44100_128&optimize_streaming_latency=1`,
    {
      method: 'POST',
      headers: { 'xi-api-key': key, 'content-type': 'application/json' },
      body: JSON.stringify({
        text,
        // Multilingual v2 speaks both English and Kiswahili in MINO's
        // selected voice (JARVIS_VOICE_ID in .env.local).
        model_id: 'eleven_multilingual_v2',
        voice_settings: {
          // Raised stability for the Swahili Man voice: its deeper, slower
          // cadence needs higher stability to avoid early phrase truncation.
          stability: 0.6,
          // Tighter similarity match preserves the voice's natural timbre.
          similarity_boost: 0.85,
          // Slightly slower than default: this voice carries weight better at
          // a measured pace and was getting the ends of words clipped at 1.05.
          speed: 0.95,
        },
      }),
    },
  )
}

/**
 * Groq streams its WAV with 0xFFFFFFFF in the RIFF and data lengths, since it
 * does not know them when it starts. Strict decoders refuse that file. Once it
 * is buffered the lengths are known, so write them in.
 */
function fixWavLengths(buf) {
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF') return buf
  buf.writeUInt32LE(buf.length - 8, 4)
  let o = 12
  while (o + 8 <= buf.length) {
    const id = buf.toString('ascii', o, o + 4)
    if (id === 'data') {
      buf.writeUInt32LE(buf.length - (o + 8), o + 4)
      break
    }
    const size = buf.readUInt32LE(o + 4)
    if (size === 0xffffffff) break
    o += 8 + size + (size % 2)
  }
  return buf
}

/** Groq's Orpheus voice: natural English, on the Groq key MINO already has. */
function groqSpeech(text) {
  return fetch('https://api.groq.com/openai/v1/audio/speech', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: process.env.MINO_GROQ_TTS_MODEL ?? 'canopylabs/orpheus-v1-english',
      voice: GROQ_VOICE,
      input: text.slice(0, 1200),
      response_format: 'wav',
    }),
  })
}

/**
 * Where /file is permitted to read from, and how big a read may get.
 *
 * The roots are realpath'd once at boot so the containment check below compares
 * like with like — on macOS os.tmpdir() is a symlink into /private/var, and a
 * string prefix test against the unresolved form would reject every screenshot.
 */
const IMAGE_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  // .svg is deliberately absent. An SVG is a scriptable document, and this
  // endpoint serves it from the bridge's own origin — the one origin allowed
  // to open the agent socket. A picture is not worth that.
}

const MAX_FILE_BYTES = 25 * 1024 * 1024

const FILE_ROOTS = [
  homedir(),
  // Both temp directories, because on macOS os.tmpdir() is the per-user
  // $TMPDIR under /var/folders while half the tools that take a screenshot
  // still write it to /tmp. Dropping one of them loses real panels.
  tmpdir(),
  '/tmp',
  ...(process.env.JARVIS_FILE_ROOTS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
].map((root) => {
  try {
    return realpathSync(root)
  } catch {
    return resolvePath(root)
  }
})

/** True when `real` sits inside one of the roots, after both are resolved. */
const withinRoots = (real) =>
  FILE_ROOTS.some((root) => {
    const rel = relative(root, real)
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
  })

// ---------------------------------------------------------------------------

/**
 * Remote media, fetched by the bridge instead of by the page.
 *
 * JARVIS used to refuse to show anything he found on the web, and the refusal
 * was not squeamishness — a bare <img src="https://some-cdn/..."> in a panel
 * genuinely did not work. Three reasons, and all three are fixed by moving the
 * fetch to this side of the wire:
 *
 *   1. Hotlink blocking. News sites and image CDNs check Referer and User-Agent
 *      and hand a browser-that-isn't-their-page a 403 or a placeholder. That is
 *      why thumbnails rendered as empty rectangles. A server-side fetch that
 *      looks like an ordinary browser and sends no referrer gets the bytes.
 *   2. Privacy. Panel HTML is authored by a model that has just been reading
 *      untrusted web pages, so a remote URL in it is a prompt-injection beacon:
 *      load it directly and the user's IP, and the fact they asked, go to a host
 *      the page chose. Proxying means the browser only ever talks to localhost
 *      and the page CSP can stay tight.
 *   3. One place to cap size, set timeouts and insist the bytes really are the
 *      media type they claim.
 *
 * The cost is that this process — unlike a browser tab — can reach the user's
 * LAN, their router's admin page, and cloud metadata endpoints. So everything
 * below is an SSRF gate first and a proxy second.
 */

const MAX_IMG_BYTES = 15 * 1024 * 1024
const MAX_MEDIA_BYTES = 200 * 1024 * 1024
const IMG_TIMEOUT_MS = 10_000
const MEDIA_TIMEOUT_MS = 30_000

// The SSRF gate and the guarded outbound clients now live in ./net.mjs, so the
// media proxy below and the page proxy share one implementation of the rules
// rather than two that can drift apart.

/**
 * The shared body of /img and /media.
 *
 * `kinds` is the list of content-type prefixes we are willing to hand back.
 * That check is load-bearing: without it this is an open proxy that will serve
 * an attacker's HTML from the bridge's own origin — the one origin allowed to
 * open the agent socket — which is the same reason IMAGE_TYPES has no .svg.
 */
async function proxyRemote(req, res, cors, { kinds, maxBytes, timeoutMs, ranged }) {
  const asked = new URL(req.url, 'http://x').searchParams.get('url') ?? ''
  const target = vetTarget(asked)

  const headers = {
    'user-agent': PROXY_UA,
    accept: ranged ? '*/*' : 'image/*,*/*;q=0.8',
    // Identity encoding so the byte cap counts the bytes we actually stream and
    // content-length means what it says. Media is already compressed anyway.
    'accept-encoding': 'identity',
  }
  // Range is the difference between a <video> that seeks and one Safari refuses
  // to play at all, so the browser's request is passed through verbatim.
  if (ranged && typeof req.headers.range === 'string') {
    headers.range = req.headers.range
  }

  const { res: upstream } = await openRemote(target, headers, timeoutMs)
  const status = upstream.statusCode ?? 0

  if (status !== 200 && status !== 206) {
    upstream.resume()
    throw proxyError(status === 404 ? 404 : 502, `upstream said ${status}`)
  }

  const type = String(upstream.headers['content-type'] ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase()
  if (!kinds.some((kind) => type.startsWith(kind))) {
    upstream.resume()
    throw proxyError(415, `not ${kinds.join(' or ')} (got ${type || 'nothing'})`)
  }

  const declared = Number(upstream.headers['content-length'])
  if (Number.isFinite(declared) && declared > maxBytes) {
    upstream.resume()
    throw proxyError(413, 'too large')
  }

  const out = {
    ...cors,
    'content-type': type,
    'x-content-type-options': 'nosniff',
    // Thumbnails get looked at, panelled again, and re-rendered on every HUD
    // repaint; re-fetching from the CDN each time is slow and rude.
    'cache-control': 'private, max-age=600',
  }
  if (Number.isFinite(declared)) out['content-length'] = String(declared)
  if (ranged) {
    // Only claim range support when the origin actually demonstrated it — a
    // 206, or an explicit accept-ranges of its own. Plenty of hosts ignore the
    // Range header and hand back the whole file with a 200; advertising
    // accept-ranges on top of that tells the video element it may seek by
    // issuing byte requests that will never be honoured, and the scrub bar
    // then misbehaves in a way that looks like our bug rather than theirs.
    if (status === 206 || upstream.headers['accept-ranges'] === 'bytes') {
      out['accept-ranges'] = 'bytes'
    }
    if (upstream.headers['content-range']) {
      out['content-range'] = upstream.headers['content-range']
    }
  }
  res.writeHead(status, out)

  // Stream with a running cap. Buffering a 200 MB video into this process
  // would stall the token stream the voice is riding on, and trusting
  // content-length would let a host that lies about it eat the heap.
  let sent = 0
  upstream.on('data', (chunk) => {
    sent += chunk.length
    if (sent > maxBytes) {
      // Headers went out long ago, so a truncated body is the only way left to
      // say no. The player sees a short read; we see this line in the log.
      console.warn(`[jarvis] proxy cut ${target.href} at ${maxBytes} bytes`)
      upstream.destroy()
      res.destroy()
      return
    }
    if (!res.write(chunk)) {
      upstream.pause()
      res.once('drain', () => upstream.resume())
    }
  })
  upstream.on('end', () => res.end())
  upstream.on('error', () => res.destroy())
  req.on('close', () => upstream.destroy())
}

// ---------------------------------------------------------------------------

/**
 * CORS, reflected rather than wildcarded.
 *
 * `*` on this origin means any page on the internet can read whatever the
 * bridge serves, so the same allowlist that guards the socket picks the
 * header. A request carrying an Origin we don't know is refused outright —
 * but a request with no Origin at all is served, because an <img src> load
 * (which is how panels fetch screenshots) never sends one.
 */
function corsFor(req) {
  const origin = req.headers.origin
  const headers = { vary: 'origin' }
  if (origin) {
    headers['access-control-allow-origin'] = origin
    headers['access-control-allow-headers'] = 'content-type'
    // The page reads which ack clip / which voice engine answered a speech
    // call, so those two headers have to survive the cross-origin hop.
    headers['access-control-expose-headers'] = 'x-mino-ack, x-mino-voice'
  }
  return headers
}

// One HTTP server for both the speech proxy and the WebSocket upgrade.
const http = await import('node:http')

const handleRequest = async (req, res) => {
  const origin = req.headers.origin
  if (origin && !originAllowed(origin)) {
    console.warn(`[jarvis] refused http request from origin ${origin}`)
    res.writeHead(403, { vary: 'origin' })
    return res.end('forbidden')
  }
  const cors = corsFor(req)

  if (req.method === 'OPTIONS') {
    res.writeHead(204, cors)
    return res.end()
  }

  if (req.method === 'GET' && req.url === '/health') {
    // The browser reads this once at boot to decide which voice engine to use.
    // STT prefers the project's own Groq Whisper key (free) and falls back to
    // ElevenLabs Scribe, so the stt flag is true if either exists. TTS is true
    // whenever ANY voice can speak — the local VoiceStudio/Piper engines count,
    // not just a cloud key — so the browser routes speech through /tts (and gets
    // the free voice) rather than the robotic system one.
    const eleven = Boolean(elevenKey())
    const stt = Boolean(process.env.GROQ_API_KEY) || eleven
    res.writeHead(200, { ...cors, 'content-type': 'application/json' })
    const tts = eleven || Boolean(process.env.GROQ_API_KEY) || VS_ENABLED || piperAvailable()
    return res.end(JSON.stringify({ ok: true, tts, stt }))
  }

  // Serve local image files to the page. Screenshots and generated art land on
  // disk as absolute paths, and a page served over http can't read file:// —
  // so the bridge, which can, hands them over.
  if (req.method === 'GET' && req.url?.startsWith('/file?')) {
    const asked = new URL(req.url, 'http://x').searchParams.get('path') ?? ''
    // Resolve symlinks BEFORE judging anything. A name ending in .png can be a
    // link pointing at /etc/hosts, and checking the suffix the caller supplied
    // would wave that straight through — which is exactly how this endpoint
    // used to serve the contents of arbitrary system files.
    let real = null
    try {
      if (isAbsolute(asked)) real = await realpath(asked)
    } catch {
      real = null
    }
    const dot = real ? real.lastIndexOf('.') : -1
    const ext = dot === -1 ? '' : real.slice(dot).toLowerCase()
    // Images only, absolute paths only, and only under roots we expect things
    // to be written to. This endpoint exists to show pictures, not to be a
    // general file read for whatever the model — or another page — asks for.
    if (!real || !Object.hasOwn(IMAGE_TYPES, ext) || !withinRoots(real)) {
      res.writeHead(400, cors)
      return res.end('images only')
    }
    try {
      const info = await stat(real)
      if (!info.isFile() || info.size > MAX_FILE_BYTES) {
        res.writeHead(413, cors)
        return res.end('too large')
      }
      // Asynchronous because this process is also pumping the agent's token
      // stream; a synchronous read of a large screenshot stalls the voice.
      const body = await readFile(real)
      res.writeHead(200, {
        ...cors,
        'content-type': IMAGE_TYPES[ext],
        'x-content-type-options': 'nosniff',
      })
      return res.end(body)
    } catch {
      res.writeHead(404, cors)
      return res.end('not found')
    }
  }

  // Remote images, fetched here so the page never talks to the wider web. The
  // renderer rewrites every http(s) <img src> in a panel to this endpoint.
  if (req.method === 'GET' && req.url?.startsWith('/img?')) {
    try {
      await proxyRemote(req, res, cors, {
        kinds: ['image/'],
        maxBytes: MAX_IMG_BYTES,
        timeoutMs: IMG_TIMEOUT_MS,
        ranged: false,
      })
    } catch (err) {
      if (res.headersSent) return res.destroy()
      res.writeHead(err.status ?? 502, cors)
      return res.end(err.message ?? 'proxy failed')
    }
    return
  }

  // The same, for video and audio. Separate from /img because the limits and
  // the Range handling are genuinely different, not because the code is.
  if (req.method === 'GET' && req.url?.startsWith('/media?')) {
    try {
      await proxyRemote(req, res, cors, {
        kinds: ['video/', 'audio/'],
        maxBytes: MAX_MEDIA_BYTES,
        timeoutMs: MEDIA_TIMEOUT_MS,
        ranged: true,
      })
    } catch (err) {
      if (res.headersSent) return res.destroy()
      res.writeHead(err.status ?? 502, cors)
      return res.end(err.message ?? 'proxy failed')
    }
    return
  }

  // A whole web page, fetched here and served from this origin so it can be
  // framed. The publisher's X-Frame-Options and CORS rules are enforced against
  // the browser, and from the browser's point of view this document is ours —
  // so an article that refuses to be embedded anywhere still opens on the
  // display. See page.mjs for what each mode does to the markup.
  //
  // No Origin header arrives on an iframe navigation, so this rides the same
  // path as an <img> load through the check at the top of this handler.
  if (req.method === 'GET' && req.url?.startsWith('/page?')) {
    const asked = new URL(req.url, 'http://x')
    const target = asked.searchParams.get('url') ?? ''
    const mode = asked.searchParams.get('mode') === 'live' ? 'live' : 'reader'
    try {
      const page = await renderPage(target, mode, `http://localhost:${PORT}`)
      res.writeHead(200, { ...cors, ...page.headers })
      return res.end(page.body)
    } catch (err) {
      // Rendered as a page rather than returned as a status, because this lands
      // inside an iframe: a bare 502 body is a blank rectangle on the display,
      // which reads as the interface being broken rather than as the article
      // being unavailable.
      res.writeHead(err.status ?? 502, {
        ...cors,
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
      })
      return res.end(
        `<!doctype html><meta charset="utf-8"><style>
           body{margin:0;padding:26px;background:transparent;color:#7fb6bf;
                font:400 13px/1.6 ui-monospace,monospace}
           b{color:#cfe9ee;font-weight:500;display:block;margin-bottom:6px}
         </style><b>This page could not be opened.</b>${
           String(err?.message ?? 'unknown error').replace(/[<&]/g, '')
         }`,
      )
    }
  }

  // Instant acknowledgement: a pre-rendered line in MINO's own voice, served
  // from memory, so he starts talking within milliseconds while the answer's
  // first sentence is still being thought of and synthesised.
  if (req.method === 'GET' && req.url === '/ack') {
    if (!ackClips.length) {
      res.writeHead(404, cors)
      return res.end('no acks')
    }
    const clip = ackClips[Math.floor(Math.random() * ackClips.length)]
    res.writeHead(200, {
      ...cors,
      'content-type': 'audio/wav',
      'cache-control': 'no-cache',
      // The page feeds this to its echo-discard so MINO's own acknowledgement
      // doesn't come back through the microphone as a phantom user turn.
      'x-mino-ack': encodeURIComponent(clip.text),
    })
    return res.end(clip.audio)
  }

  if (req.method === 'POST' && req.url === '/tts') {
    const key = elevenKey()
    // A local engine (VoiceStudio or Piper) is speech enough on its own now, so
    // the bridge no longer needs a cloud key to serve /tts.
    if (!key && !process.env.GROQ_API_KEY && !VS_ENABLED && !piperAvailable()) {
      res.writeHead(503, cors)
      return res.end('no speech engine')
    }
    // A spoken line is a few hundred bytes. Anything approaching this is not a
    // sentence, and buffering it unbounded would let one request eat the heap.
    let body = ''
    let overflowed = false
    for await (const chunk of req) {
      body += chunk
      if (body.length > 64 * 1024) {
        overflowed = true
        break
      }
    }
    if (overflowed) {
      req.destroy()
      res.writeHead(400, cors)
      return res.end('body too large')
    }
    // Inside a try: this handler is async with nothing catching its rejection,
    // so a malformed body used to take the entire bridge down with it.
    let text
    try {
      ;({ text } = JSON.parse(body || '{}'))
    } catch {
      res.writeHead(400, cors)
      return res.end('bad json')
    }
    if (!text) {
      res.writeHead(400, cors)
      return res.end('no text')
    }
    /**
     * One voice after another until one speaks, cheapest first. The two LOCAL
     * engines lead — VoiceStudio, then Piper — so a normal session never
     * touches a paid voice; ElevenLabs (MINO's chosen Swahili Man voice) and
     * Groq's Orpheus are the emergency tail, only reached if both local engines
     * are missing or broken. A provider that says it is out of credit or not
     * enabled is skipped for a while rather than asked again on every sentence,
     * which only added a dead round trip before the fallback. If every voice
     * fails the page uses the system voice.
     */
    const failures = []
    // VoiceStudio: free and local, the reason it was installed. English only
    // (KittenTTS), so Kiswahili skips it and lands on Piper's Swahili voice.
    if (VS_ENABLED && !looksSwahili(text) && Date.now() > ttsBenched.vs) {
      try {
        const upstream = await voiceStudioSpeech(text)
        if (upstream.ok) {
          const audio = Buffer.from(await upstream.arrayBuffer())
          res.writeHead(200, { ...cors, 'content-type': 'audio/wav', 'cache-control': 'no-cache', 'x-mino-voice': 'voicestudio' })
          return res.end(audio)
        }
        const detail = await upstream.text().catch(() => '')
        failures.push(`voicestudio ${upstream.status}`)
        // 503 + Retry-After on a cold start means the model is still loading or
        // downloading: look again soon. Any other refusal is a longer skip so a
        // misconfigured server doesn't stall every sentence.
        const retry = Number(upstream.headers.get('retry-after'))
        benchVoice('vs', `VoiceStudio refused (${upstream.status})${detail ? ` — ${detail.slice(0, 80)}` : ''}`,
          retry > 0 ? retry * 1000 : (upstream.status === 503 ? 30_000 : BENCH_MS))
      } catch (err) {
        // Not running / unreachable: skip it briefly rather than paying a failed
        // connection on every sentence while it comes up.
        failures.push(`voicestudio ${err?.name === 'AbortError' ? 'timed out' : err?.message ?? err}`)
        benchVoice('vs', `VoiceStudio is not reachable on ${VS_URL}`, 2 * 60_000)
      }
    }
    // Offline and unlimited: the local neural voice, incl. a Kiswahili one. Ahead
    // of the cloud voices so speech stays free even when VoiceStudio is down.
    if (piperAvailable()) {
      try {
        const audio = await piperSpeak(text)
        res.writeHead(200, { ...cors, 'content-type': 'audio/wav', 'cache-control': 'no-cache', 'x-mino-voice': 'piper' })
        return res.end(audio)
      } catch (err) {
        failures.push(`piper ${err?.message ?? err}`)
      }
    }
    if (key && Date.now() > ttsBenched.eleven) {
      try {
        const upstream = await elevenSpeech(key, text)
        if (upstream.ok) {
          res.writeHead(200, { ...cors, 'content-type': 'audio/mpeg', 'cache-control': 'no-cache', 'x-mino-voice': 'elevenlabs' })
          // Pipe it through rather than buffering. Waiting for the whole file
          // here would throw away everything the streaming endpoint bought us.
          for await (const chunk of upstream.body) res.write(Buffer.from(chunk))
          return res.end()
        }
        const detail = await upstream.text()
        failures.push(`elevenlabs ${upstream.status}`)
        if (upstream.status === 401 || upstream.status === 402 || /quota|credits/i.test(detail)) {
          benchVoice('eleven', `ElevenLabs refused (${/quota/i.test(detail) ? 'out of credits' : upstream.status})`)
        }
      } catch (err) {
        failures.push(`elevenlabs ${err?.message ?? err}`)
      }
    }
    if (process.env.GROQ_API_KEY && Date.now() > ttsBenched.groq) {
      try {
        const upstream = await groqSpeech(text)
        if (upstream.ok) {
          const audio = fixWavLengths(Buffer.from(await upstream.arrayBuffer()))
          res.writeHead(200, { ...cors, 'content-type': 'audio/wav', 'cache-control': 'no-cache', 'x-mino-voice': 'groq' })
          return res.end(audio)
        }
        const detail = await upstream.text()
        failures.push(`groq ${upstream.status}`)
        if (upstream.status === 429) {
          // The daily allowance (a hundred sentences) is spent: rest until it
          // resets rather than paying a dead round trip on every sentence.
          const wait = Number(upstream.headers.get('retry-after'))
          benchVoice('groq', 'Groq voice is out of its free daily allowance', wait > 0 ? wait * 1000 : 60 * 60_000)
        } else if (upstream.status >= 400 && upstream.status < 500) {
          benchVoice('groq', /terms/i.test(detail)
            ? 'Groq voice needs its terms accepted at https://console.groq.com/playground?model=canopylabs%2Forpheus-v1-english'
            : `Groq voice refused (${upstream.status})`,
          // Accepting the terms is one click away, so look again soon.
          /terms/i.test(detail) ? 60_000 : BENCH_MS)
        }
      } catch (err) {
        failures.push(`groq ${err?.message ?? err}`)
      }
    }
    res.writeHead(502, cors)
    return res.end(failures.join('; ') || 'every voice is paused after failing; retrying shortly')
  }

  // Speech to text. The browser captures one spoken segment as a compressed
  // audio blob and posts the raw bytes here; the bridge hands them to
  // ElevenLabs Scribe and returns the transcript. This is what replaced the
  // browser's own SpeechRecognition — that API dies silently under always-on
  // use, and a server-side transcriber cannot. Detecting that the user is
  // speaking at all is done locally with voice-activity detection, which never
  // touches this endpoint; this is only for the words.
  // Voice ID: the face posts each utterance as raw 16 kHz Float32 PCM, in
  // parallel with /stt, and drops the transcript if it is not the owner.
  if (req.method === 'POST' && req.url === '/voiceid') {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      chunks.push(chunk)
      size += chunk.length
      if (size > 4 * 1024 * 1024) { req.destroy(); return }
    }
    const buf = Buffer.concat(chunks)
    const pcm = new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 4))
    const verdict = await checkClip(Float32Array.from(pcm))
    res.writeHead(200, { ...cors, 'content-type': 'application/json' })
    return res.end(JSON.stringify(verdict))
  }

  if (req.method === 'POST' && req.url === '/stt') {
    if (!elevenKey()) {
      res.writeHead(503, cors)
      return res.end('no elevenlabs key')
    }

    const type = req.headers['content-type'] || 'audio/webm'
    const chunks = []
    let size = 0
    let overflowed = false
    // A few seconds of Opus is well under a megabyte; 25 MB is a generous
    // ceiling that still refuses a runaway stream before it eats the heap.
    for await (const chunk of req) {
      chunks.push(chunk)
      size += chunk.length
      if (size > 25 * 1024 * 1024) {
        overflowed = true
        break
      }
    }
    if (overflowed) {
      req.destroy()
      res.writeHead(413, cors)
      return res.end('audio too large')
    }
    // Silence, or a click. Nothing to transcribe, and calling out to the API
    // for it would only add latency to a non-answer.
    if (size < 1200) {
      res.writeHead(200, { ...cors, 'content-type': 'application/json' })
      return res.end(JSON.stringify({ text: '' }))
    }

    try {
      const { text } = await transcribeAudio(Buffer.concat(chunks), type)
      res.writeHead(200, { ...cors, 'content-type': 'application/json' })
      return res.end(JSON.stringify({ text }))
    } catch (err) {
      res.writeHead(err.status ?? 502, cors)
      return res.end(String(err?.message ?? err))
    }
  }

  res.writeHead(404, cors)
  res.end()
}

const server = http.createServer((req, res) => {
  // The handler is async, so anything it throws would otherwise become an
  // unhandled rejection and leave the browser waiting on a socket that is
  // never going to answer.
  handleRequest(req, res).catch((err) => {
    console.error('[jarvis] request failed:', err)
    if (!res.headersSent) res.writeHead(500)
    res.end()
  })
})

const wss = new WebSocketServer({
  server,
  // The handshake is the only place a page can be turned away, so it happens
  // here rather than after the socket is open. Rejections are logged loudly:
  // the likeliest cause is a dev server on an unexpected port, and a silent
  // 403 would look like the bridge simply isn't running.
  verifyClient: ({ origin, req }, done) => {
    const path = (req.url ?? '/').split('?')[0]
    if (path !== '/' && path !== '/ws') {
      console.warn(`[jarvis] rejected websocket on path ${path}`)
      return done(false, 403, 'Forbidden')
    }
    if (!originAllowed(origin)) {
      console.warn(
        `[jarvis] rejected websocket from origin ${origin ?? '(none)'}` +
          ' — set JARVIS_ALLOWED_ORIGINS to permit it',
      )
      return done(false, 403, 'Forbidden')
    }
    done(true)
  },
})
/**
 * Loopback only. The bridge runs shell commands, and its Origin check stops
 * browsers, not programs — anything on the Wi-Fi can send any Origin header.
 * The phone reaches it only through bridge/face-tls.mjs, which demands the
 * access key first.
 */
server.listen(PORT, process.env.JARVIS_BRIDGE_HOST || '127.0.0.1')

console.log(`[jarvis] bridge listening on ws://localhost:${PORT} (this PC only)`)
console.log(
  `[jarvis] speech ${elevenKey() ? 'via ElevenLabs (key from MCP config)' : 'using browser fallback voice'}`,
)
console.log(`[jarvis] fast lane ${FAST_MODEL} · effort ${FAST_EFFORT}; large lane ${LARGE_MODEL} · effort ${LARGE_EFFORT}`)
console.log(
  `[jarvis] writes ${ALLOW_WRITES ? 'ENABLED' : 'disabled'}` +
    (ALLOW_WRITES ? '' : ' — set JARVIS_ALLOW_WRITES=1 to permit shell/file/device actions'),
)
// Re-time whatever survived a restart and start the tick. Nothing is spoken
// until a window connects and registers a sink, so a due reminder waits.
void rearmReminders()
// Asynchronous, so it lands a beat after the rest of the banner. Worth printing
// at all because a browser that has never been launched is indistinguishable at
// the tool boundary from one that is broken, and this is the one place the
// difference can be stated before anybody asks a question that depends on it.
void chromeAvailable().then((ok) => {
  console.log(
    ok
      ? `[jarvis] browser control ready${ALLOW_WRITES ? '' : ' (reading only — clicking and typing need JARVIS_ALLOW_WRITES=1)'}`
      : '[jarvis] browser control will start a dedicated MINO Chrome on first use',
  )
})

console.log(
  '[jarvis] accepting local dev origins' +
    (ALLOW_LAN ? ' plus any origin on this LAN (phone access)' : '') +
    (EXTRA_ORIGINS.size ? ` plus ${[...EXTRA_ORIGINS].join(', ')}` : '') +
    (ALLOW_NO_ORIGIN ? ' and clients that send no origin' : ''),
)

/**
 * What to tell the browser when a turn ends badly. Plain sentences, because
 * whatever reaches the client is liable to be spoken.
 */
const RESULT_FAILURES = {
  error_during_execution: 'The turn failed part way through.',
  error_max_turns: 'The turn ran too long and was stopped.',
  error_max_budget_usd: 'The budget for this turn ran out.',
  error_max_structured_output_retries: 'The answer could not be assembled.',
  default: 'The turn ended without an answer.',
}

/**
 * The full Claude Code agent: every MCP server, the HUD, the browser, the PC
 * controls and the camera, behind decideTool. Built per connection because the
 * in-process servers close over that socket. Used by the Claude-only brain and
 * by the Groq brain when it hands a task off with claude_task.
 */
/**
 * Two lanes for work handed to the agent.
 *
 *   fast  — most requests: open, check, send, find, fix one thing. Sonnet at
 *           low effort answers in seconds rather than a minute.
 *   large — real projects: build, research, analyse, reorganise, write a
 *           plan. Opus, more thinking, and room for 200 steps instead of 40,
 *           so a long job is not cut off half way.
 *
 * JARVIS_MODEL / JARVIS_EFFORT still override the large lane, and
 * MINO_FAST_MODEL / MINO_FAST_EFFORT the fast one.
 */
const LARGE_TASK = /\b(build|develop|code (a|an|the|me)|create (a|an|the|me) (app|website|site|system|program|project|dashboard|game|api)|research|investigate|analy[sz]e|analysis|report|business plan|strategy|plan (for|my|a|an|the)|write (a|an|the|me) (report|document|essay|proposal|book|chapter|plan|article|script)|refactor|migrate|deploy|organi[sz]e (all|my|every)|clean up (all|my)|every (file|folder|email)|all (of )?my (files|emails|projects|folders)|whole|entire|full (system|diagnos\w*|audit|review)|audit|step by step|compare|summari[sz]e (all|every|my))\b/i
function laneFor(task) {
  return LARGE_TASK.test(task) || String(task).length > 220 ? 'large' : 'fast'
}

function agentOptions({ send, ask, lane = 'fast' }) {
  return {
    // Everything Claude Code has configured, plus the HUD as an in-process
    // server. The HUD's handler closes over this socket, so a `display` call
    // lands on screen directly — which is also why this object is built per
    // connection rather than once.
    mcpServers: {
      ...MCP_SERVERS,
      jarvis: displayServer(
        (panel) => send({ type: 'panel', panel }),
        (blade) => send({ type: 'blade', blade }),
      ),
      // The interface controls, on the same socket. A separate key because
      // MCP tool names are `mcp__<key>__<tool>` and one key can only carry
      // one server; the underscore in it is why decideTool and announceTool
      // both name `jarvis_ui` explicitly.
      jarvis_ui: uiServer((op, args) => send({ type: 'ui', op, args })),
      // The MINO browser, driven over Chrome DevTools Protocol by cdp.mjs.
      // A dedicated Chrome profile stays signed in to the user's mail and
      // calendar. Built here with the rest so the write gate is read once,
      // at the same point as everything else.
      jarvis_chrome: chromeServer({ allowWrites: ALLOW_WRITES }),
      // Local Windows actions: status always; desktop controls when writes
      // are enabled. This stays separate from browser control so the model
      // can tell where an action will occur.
      mino_pc: windowsServer({ allowWrites: ALLOW_WRITES }),
      // The camera, which unlike everything else here has to ask and wait.
      jarvis_eyes: visionServer(ask),
    },
    // A plain system prompt, not the claude_code preset. The preset is
    // tuned for a coding agent — verbose, file-oriented, and a large chunk
    // of input tokens on every turn. Replacing it makes the persona stick,
    // keeps answers short enough to speak, and cuts cost per turn.
    systemPrompt: SYSTEM_PROMPT,
    // Run from the home directory so project-scoped MCP servers don't shadow
    // the global ones, and so file tools have a sane root.
    cwd: homedir(),
    // No filesystem settings at all. Left to its default the SDK loads
    // ~/.claude/settings.json and settings.local.json exactly as the CLI
    // does — which on a working machine means a bypassPermissions default
    // and a pile of allow-rules for Bash. Allow-rules are matched before the
    // permission callback, so decideTool below would never even be asked
    // about the tools it most needs to refuse. Empty makes this bridge the
    // only authority. It also stops the global CLAUDE.md riding along on
    // every voice turn, carrying instructions written for a coding agent
    // into a conversation that is meant to be two sentences long.
    //
    // The cost is that MCP servers stop being discovered too, which is why
    // mcpServers above passes them in by hand.
    settingSources: [],
    // Stated explicitly, and it has to be.
    //
    // With no `model` here the SDK falls back to its own default, which on
    // this machine resolved to claude-opus-4-8[1m] — not what src/config.ts
    // declares for the browser-direct path, and not anything anyone chose.
    // Normally your own `/model` preference would decide, but that lives in
    // the settings files `settingSources: []` deliberately stops loading, so
    // without this line nothing in the project has a say at all.
    model: lane === 'large' ? LARGE_MODEL : FAST_MODEL,
    effort: lane === 'large' ? LARGE_EFFORT : FAST_EFFORT,
    // 24 turns was the original ceiling and enough for single-tool questions.
    // Multi-step requests (web search → fetch a page → read it → answer)
    // reliably exceed it: the discovery phase at 'high' effort burns 6-10
    // turns on tool-search alone before the actual work begins. 40 keeps
    // the safety net in place (a runaway loop will still be stopped) while
    // letting a real three- or four-tool chain run to completion.
    maxTurns: lane === 'large' ? 200 : 40,
    permissionMode: 'default',
    // Without this the SDK only emits whole assistant messages, and JARVIS
    // would sit silent until the entire answer was written. Partial events
    // are what let speech start on the first finished sentence.
    includePartialMessages: true,
    // Signature is (toolName, input, options) and it must return a
    // PermissionResult object. Returning a bare boolean silently denies
    // everything, with the tool name arriving undefined.
    //
    // Worth knowing: this is a last gate, not the only one. Calls the CLI
    // has already settled never arrive here — its own classifier waves
    // through a `Bash: echo hello` without asking, and only reaches us for
    // something with a consequence, like a `touch`. So a deny here is
    // reliable; an absence of a call here is not proof nothing ran.
    canUseTool: async (toolName) => {
      const ok = decideTool(toolName)
      console.log(`[jarvis] tool ${toolName} -> ${ok ? 'allow' : 'deny'}`)
      return ok
        ? { behavior: 'allow' }
        : {
            behavior: 'deny',
            // Every word of this can end up spoken, so it carries no command
            // to read out — the persona is forbidden from saying one aloud.
            message:
              'Blocked: JARVIS is running in read-only mode and cannot take' +
              ' actions that change anything. Tell the user this action is' +
              ' unavailable until they enable write access on the machine.',
          }
    },
  }
}

/**
 * One MINO, whichever screen you are talking to. The PC window and the phone
 * app are separate connections; they used to be separate conversations too,
 * so the phone had no idea what was just said at the desk. Both now read and
 * write the same recent history and resume the same agent session.
 */
const MIND_FILE = resolvePath('.mino', 'conversation.json')
const SHARED_MIND = { history: (() => {
  try {
    const saved = JSON.parse(readFileSync(MIND_FILE, 'utf8'))
    // Older than a day is a different conversation; keep the memory.json facts, drop the chat.
    if (Array.isArray(saved?.history) && Date.now() - (saved.at ?? 0) < 24 * 3600_000) {
      return saved.history.filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string').slice(-24)
    }
  } catch {}
  return []
})() }
/** Saved after each turn, so a restart or crash does not wipe what was just said. */
function saveMind() {
  try { writeFileSync(MIND_FILE, JSON.stringify({ at: Date.now(), history: SHARED_MIND.history.slice(-24) }), 'utf8') } catch {}
}
let claudeSessionId = null

/**
 * The org wall. When the workspace has disabled Claude Code on the
 * subscription, every agent turn comes back with this sentence as its
 * "answer". It is not a task result, so it is detected here once and the
 * bridge stops asking Claude for a while — Groq then covers actions with
 * its own tools instead of relaying the refusal to the user as speech.
 */
const CLAUDE_WALL = /organization has disabled Claude subscription|Failed to authenticate|OAuth session expired|Invalid API key|Please run \/login|not logged in/i
let claudeBlockedUntil = 0
const claudeDown = () => Date.now() < claudeBlockedUntil
const CLAUDE_UNAVAILABLE = 'claude-unavailable'

wss.on('connection', (socket) => {
  console.log('[jarvis] client connected')

  // Answer the HUD straight away rather than making it wait for the agent's
  // first turn. Refined later by the real init message.
  socket.send(
    JSON.stringify({ type: 'ready', servers: Object.keys(MCP_SERVERS) }),
  )

  // Groq is the local no-Claude-credit path. It deliberately shares the same
  // WebSocket protocol as the Claude bridge, so the voice and text interface
  // needs no second frontend or special mode.
  if (groqEnabled() || kimiEnabled()) {
    let busy = false
    let controller = null
    const groqHistory = SHARED_MIND.history
    const waiting = new Map()
    let captures = 0

    const send = (msg) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg))
    }

    /**
     * A reminder is the only thing this bridge says that nobody asked for in the
     * moment, so it cannot ride a turn — it arrives as an out-of-band ui frame
     * and the face speaks it.
     *
     * Broadcast to every interface rather than sent on this socket, because
     * which window is allowed to speak is decided in the browser and invisible
     * from here. Sending it to one socket risks spending it on a standby window
     * with no audio unlocked; sending it to all means the one in control says it
     * and the rest ignore it.
     */
    const reminderSink = (text) => {
      const frame = JSON.stringify({ type: 'ui', op: 'alert', args: { text } })
      for (const client of wss.clients) {
        if (client.readyState === client.OPEN) client.send(frame)
      }
    }
    setReminderSink(reminderSink)

    /**
     * The one thing this path has to ask the browser for rather than push at it.
     *
     * see_user has no camera here — the hardware is over there — so a frame has
     * to be requested and waited on, correlated by id because more than one
     * could be in flight, and timed out because a browser closed mid-question
     * would otherwise hold the turn open for ever. Same protocol as the Claude
     * path's ask(), and the browser side cannot tell the two apart.
     */
    const request = (kind, args, timeoutMs = 30_000) =>
      new Promise((resolve, reject) => {
        if (socket.readyState !== socket.OPEN) {
          return reject(new Error('the interface is not connected'))
        }
        const id = `q${++captures}`
        const timer = setTimeout(() => {
          waiting.delete(id)
          reject(new Error('the camera did not answer in time'))
        }, timeoutMs)
        waiting.set(id, { resolve, timer })
        send({ type: kind, id, ...args })
      })
    const capture = (args, timeoutMs) => request('capture', args, timeoutMs)

    /**
     * The hand-off to the full agent.
     *
     * Groq answers conversation in a fraction of a second but can only reach
     * its own short list of tools. Anything beyond them — any app or window,
     * the browser, mail, a shell, files anywhere, research, code — it passes
     * here, and Claude Code does the work with every tool it has. The answer
     * streams straight to the interface on the same turn id, so speech starts
     * on Claude's first sentence rather than after Groq re-reads it.
     *
     * One Claude conversation per connection, resumed task to task, so "now
     * save that to my desktop" knows what "that" was.
     */
    // claudeSessionId is shared too (module scope, see SHARED_MIND)
    const tasks = new Set()

    /**
     * Runs a task on the full agent and resolves with its answer — or, if the
     * turn is superseded first (a new utterance, a barge-in, a phantom
     * transcript), resolves at once with nothing and lets the task carry on.
     *
     * Real work takes Claude twenty seconds to a few minutes, and the voice
     * loop cancels the turn in progress on anything it hears. Killing the task
     * with the turn meant a stray "thank you" from the room silently threw
     * away "shut down my PC". Now only an explicit stop (STOP_WORDS) ends a
     * task; a detached one finishes in the background and announces its
     * result the way a reminder does.
     */
    const delegate = (task, askId, signal) =>
      new Promise((resolve, reject) => {
        const abortController = new AbortController()
        const job = { abortController, detached: false, task }
        // One conversation at a time resumes the shared session; a task that
        // starts while another is running gets a fresh one rather than racing
        // it for the same history.
        const resume = !tasks.size && claudeSessionId ? { resume: claudeSessionId } : {}
        tasks.add(job)
        const announced = new Set()
        let streamed = ''
        let afterTool = false
        const detach = () => {
          if (job.detached) return
          job.detached = true
          console.log(`[mino] task continues in the background: ${task.slice(0, 60)}`)
          resolve({ text: '', streamed: true, detached: true })
        }
        if (signal?.aborted) detach()
        else signal?.addEventListener('abort', detach, { once: true })

        ;(async () => {
          const started = Date.now()
          let final = ''
          try {
            const session = query({
              prompt: task,
              options: { ...agentOptions({ send, ask: request, lane: laneFor(task) }), abortController, ...resume },
            })
            for await (const m of session) {
              if (m.session_id && resume.resume !== undefined) claudeSessionId = m.session_id
              else if (m.session_id && !claudeSessionId) claudeSessionId = m.session_id
              if (m.type === 'stream_event' && !job.detached) {
                const ev = m.event
                if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
                  // Separate the narration before a tool from the report after
                  // it, or "Opening it now." and "It is open." run together.
                  // Only the first chunk after a tool: every chunk used to get
                  // one, which split words apart ("s ixty-five").
                  const gap = afterTool && streamed && !/\s$/.test(streamed) && !/^\s/.test(ev.delta.text) ? ' ' : ''
                  afterTool = false
                  streamed += gap + ev.delta.text
                  send({ type: 'text', ask: askId, delta: gap + ev.delta.text })
                }
                if (ev?.type === 'content_block_start' && ev.content_block?.type === 'tool_use') {
                  const { id, name } = ev.content_block
                  if (!announced.has(id) && name !== 'mcp__jarvis__display' && !name.startsWith('mcp__jarvis_ui__')) {
                    send({ type: 'tool', ask: askId, name })
                  }
                  announced.add(id)
                  afterTool = true
                }
              }
              if (m.type === 'result') {
                if (m.subtype !== 'success') {
                  console.error(`[mino] task failed: ${m.subtype}`, m.errors ?? '')
                  throw new Error(RESULT_FAILURES[m.subtype] ?? RESULT_FAILURES.default)
                }
                final = m.result || streamed
                break
              }
            }
            console.log(`[mino] ${laneFor(task)} task done in ${Math.round((Date.now() - started) / 1000)}s: ${final.replace(/\s+/g, ' ').slice(0, 100)}`)
            if (job.detached) reminderSink(final.slice(0, 600) || 'The task is finished, sir.')
            else resolve({ text: final || streamed, streamed: Boolean(streamed) })
          } catch (err) {
            if (abortController.signal.aborted) {
              console.log(`[mino] task stopped: ${task.slice(0, 60)}`)
              if (!job.detached) resolve({ text: 'Stopped, sir.', streamed: false })
              return
            }
            console.error(`[mino] task error: ${err?.message ?? err}`)
            if (job.detached) reminderSink(`I'm afraid that task failed: ${String(err?.message ?? err).slice(0, 200)}`)
            else reject(err)
          } finally {
            tasks.delete(job)
            signal?.removeEventListener('abort', detach)
          }
        })()
      })

    /** "Stop", "cancel", "acha" — the only things that end a running task. */
    const STOP_WORDS = /^\W*(stop|cancel|abort|halt|never ?mind|forget it|acha|simama|sitisha|wacha)\b/i
    const EXIT_WORDS = /\b(exit|quit|close|shut ?down|turn off|switch off|funga|zima)\s+(mino|nino|minu|yourself|ur ?self|your ?self)\b/i

    /**
     * Instructions get an immediate spoken ack ("Right away, sir.") so the
     * model's thinking time is not dead air. Routing itself no longer uses
     * this: every turn goes to the Kimi lane, which decides what needs tools.
     */
    const ACTION = /\b(open|close|launch|start|shut\s?down|power off|restart|reboot|turn (on|off)|switch|install|uninstall|download|upload|delete|remove|create|make|write|edit|save|rename|move|copy|send|e-?mail|message|reply|post|search|find|look up|google|browse|check|scan|diagnos\w*|fix|repair|clean|update|upgrade|run|play|pause|resume|schedule|book|remind|ring|call|alert|notify|screenshot|take a|show me|type|click|go to|navigate|organi[sz]e|summari[sz]e|translate|generate|draw|build|code|deploy|pair|connect|mute|unmute|volume|brightness|lock|kill|close|minimi[sz]e|maximi[sz]e|record|print|order|buy|pay|transfer|backup|back up|sync|share|upload|convert|compress|extract|unzip|zip)\b/i
    const ACTION_SW = /\b(fungua|funga|zima|washa|anzisha|tafuta|tuma|piga|cheza|andika|angalia|futa|hifadhi|pakua|weka|nikumbushe|nipigie|tengeneza|safisha|sasisha|chunguza|rekebisha)\w*/i
    const routeToClaude = (text) =>
      text.split(/\s+/).filter(Boolean).length >= 2 && (ACTION.test(text) || ACTION_SW.test(text) || LARGE_TASK.test(text))

    socket.on('message', async (raw) => {
      let msg
      try { msg = JSON.parse(raw.toString()) } catch { return }

      if (msg.type === 'reply') {
        const entry = waiting.get(msg.id)
        if (!entry) return
        waiting.delete(msg.id)
        clearTimeout(entry.timer)
        entry.resolve(msg)
        return
      }

      if (msg.type === 'interrupt') {
        controller?.abort()
        return
      }

      if (msg.type !== 'ask' || typeof msg.text !== 'string') return
      // "Exit MINO", "close yourself", "funga MINO": the desktop app watches
      // for this file and quits. The model only ever answered "Goodbye".
      if (EXIT_WORDS.test(msg.text)) {
        console.log(`[mino] ask ${msg.id}: ${msg.text.slice(0, 80)} — exiting`)
        for (const job of tasks) job.abortController.abort()
        controller?.abort()
        try { writeFileSync(join(PROJECT_ROOT, '.mino', 'quit-request'), String(Date.now())) } catch { /* not under the desktop app */ }
        send({ type: 'text', ask: msg.id, delta: 'Shutting down. Goodbye, sir.' })
        send({ type: 'done', ask: msg.id, text: 'Shutting down. Goodbye, sir.' })
        return
      }
      if (STOP_WORDS.test(msg.text) && tasks.size) {
        console.log(`[mino] ask ${msg.id}: ${msg.text.slice(0, 80)} — stopping ${tasks.size} task(s)`)
        for (const job of tasks) job.abortController.abort()
        controller?.abort()
        send({ type: 'text', ask: msg.id, delta: 'Stopped, sir.' })
        send({ type: 'done', ask: msg.id, text: 'Stopped, sir.' })
        return
      }
      // Instant local path: time, volume, media, lock, known apps and Voice
      // ID enrollment answered in ~0.1 s, with no model call at all.
      const instant = await instantReply(msg.text).catch(() => null)
      if (instant) {
        console.log(`[mino] ask ${msg.id}: ${msg.text.slice(0, 80)} — instant: ${instant.slice(0, 60)}`)
        send({ type: 'text', ask: msg.id, delta: instant })
        send({ type: 'done', ask: msg.id, text: instant })
        return
      }
      if (busy) {
        // A new utterance is an implicit interruption. Do not reject it while
        // the previous network turn is unwinding.
        controller?.abort()
        const deadline = Date.now() + 1500
        while (busy && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
      }
      if (busy) {
        return send({
          type: 'error',
          ask: msg.id,
          message: 'The previous request did not stop cleanly.',
        })
      }

      busy = true
      console.log(`[mino] ask ${msg.id}: ${msg.text.slice(0, 80)}`)
      controller = new AbortController()
      const signal = controller.signal
      /**
       * A look through the local vision model runs to two minutes, and the
       * client abandons a turn that has been silent for exactly that long — so
       * without this the answer arrives to a listener that has already gone.
       * Any frame re-arms its timer, and a type it does not know is dropped
       * without a sound, which makes 'alive' the cheapest possible heartbeat:
       * nothing on screen, nothing in the speaker, no tool badge re-firing.
       */
      const beat = setInterval(() => send({ type: 'alive', ask: msg.id }), 20_000)

      try {
        const ctx = { capture, signal, streamed: false, ui: (op, args) => send({ type: 'ui', op, args }) }
        ctx.delegate = async (task) => {
          ctx.delegated = true
          const out = await delegate(task, msg.id, signal)
          // The org wall arrives dressed as an answer (see CLAUDE_WALL above).
          // Throwing rather than returning it lets every caller fall back to
          // Groq's own tools instead of speaking the refusal aloud.
          if (CLAUDE_WALL.test(out.text ?? '')) {
            if (!claudeDown()) console.warn('[mino] Claude Code blocked by the organization — Groq covers actions with its own tools for the next 30 minutes')
            claudeBlockedUntil = Date.now() + 30 * 60_000
            throw new Error(CLAUDE_UNAVAILABLE)
          }
          // Already on the wire as it was written; sending it again would
          // make MINO say the whole answer twice.
          if (out.streamed) ctx.streamed = true
          return out.text
        }
        // The Kimi lane: MINO's full-time brain — the same tool belt on a
        // much stronger model, with Groq as its fallback.
        ctx.kimi = async (task) => kimiReply(
          task,
          (name) => { if (name !== 'claude_task') send({ type: 'tool', ask: msg.id, name }) },
          groqHistory,
          ctx,
        )
        let text
        // Kimi K2 is the full-time brain: every turn — small talk and heavy
        // work alike — runs on it with the full tool belt. Claude stays
        // reachable through the claude_task tool for what only its MCP
        // servers can do; Groq covers a turn when Kimi itself fails.
        if (routeToClaude(msg.text)) {
          // Said at once, so the wait for the first sentence is not silence.
          send({ type: 'text', ask: msg.id, delta: ACTION_SW.test(msg.text) ? 'Sawa, bwana. ' : 'Right away, sir. ' })
        }
        const runGroq = () => groqReply(
          msg.text,
          (name) => { if (name !== 'claude_task') send({ type: 'tool', ask: msg.id, name }) },
          groqHistory,
          ctx,
        )
        // Claude as the main brain (MINO_BRAIN=claude, the default): every
        // turn — chat, reasoning and actions — goes to Claude with its full
        // tool belt. Kimi/Groq only cover a turn when Claude is blocked or fails.
        if (CLAUDE_BRAIN && !claudeDown()) {
          try {
            text = await ctx.delegate(msg.text)
            if (text) {
              groqHistory.push({ role: 'user', content: msg.text }, { role: 'assistant', content: text })
              if (groqHistory.length > 24) groqHistory.splice(0, groqHistory.length - 24)
            }
          } catch (err) {
            if (signal.aborted || ctx.streamed) throw err
            console.warn(`[mino] Claude brain failed (${err?.message ?? err}) — backup brain covers the turn`)
            ctx.delegated = false
          }
        }
        if (text === undefined) try {
          text = kimiEnabled() && Date.now() > kimiBenchedUntil ? await ctx.kimi(msg.text) : await runGroq()
        } catch (err) {
          // A lane failing (rate limit, a bad sample, an outage) is no reason
          // to fail the user. Not after a hand-off already started, or the
          // task would run twice.
          if (signal.aborted || ctx.streamed || (ctx.delegated && err?.message !== CLAUDE_UNAVAILABLE)) throw err
          if (kimiEnabled()) {
            // Out of credits (402): every turn pays a doomed Kimi call before
            // the fallback even starts. Skip the lane for a while instead —
            // one warn per bench window, not one per sentence.
            if (/\(402\)/.test(err?.message ?? '')) {
              if (Date.now() > kimiBenchedUntil) {
                console.warn('[mino] Kimi is out of OpenRouter credits — Groq takes over for 30 minutes')
              }
              kimiBenchedUntil = Date.now() + 30 * 60_000
            } else {
              console.warn(`[mino] Kimi failed (${err?.message ?? err}) — Groq covers the turn`)
            }
            text = await runGroq()
          } else if (!claudeDown()) {
            console.warn(`[mino] Groq failed (${err?.message ?? err}) — handing the turn to Claude`)
            text = await ctx.delegate(msg.text)
          } else {
            throw err
          }
        }
        // An interrupted turn is settled on the client already. Speaking into
        // one would put an abandoned answer on top of the next question.
        console.log(`[mino] reply ${msg.id}: ${String(text ?? '').replace(/\s+/g, ' ').slice(0, 100)}`)
        if (signal.aborted) return
        if (!ctx.streamed) send({ type: 'text', ask: msg.id, delta: text })
        send({ type: 'done', ask: msg.id, text })
        saveMind()
      } catch (err) {
        if (!signal.aborted) send({ type: 'error', ask: msg.id, message: String(err?.message ?? err) })
      } finally {
        clearInterval(beat)
        controller = null
        busy = false
      }
    })

    socket.on('close', () => {
      controller?.abort()
      for (const entry of waiting.values()) clearTimeout(entry.timer)
      waiting.clear()
      clearReminderSink(reminderSink)
      console.log('[mino] Groq client disconnected')
    })
    console.log(`[mino] ${CLAUDE_BRAIN ? 'Claude' : kimiEnabled() ? 'Kimi' : 'Groq'} brain ready`)
    return
  }

  /** Resolves the pending user message into the SDK's input generator. */
  let deliver = null
  let closed = false
  const inbox = []

  async function* userMessages() {
    while (!closed) {
      const text =
        inbox.shift() ??
        (await new Promise((resolve) => {
          deliver = resolve
        }))
      if (closed || text == null) return
      yield {
        type: 'user',
        message: { role: 'user', content: text },
        parent_tool_use_id: null,
      }
    }
  }

  const send = (msg) => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg))
  }

  /**
   * Which question the agent is currently answering.
   *
   * The stream carries no notion of a turn, so without this the client cannot
   * tell the tail of an abandoned answer from the start of the new one — it
   * attaches a listener and receives whatever is on the socket. Echoing the
   * id the client sent lets it ignore anything that is not its own, which is
   * the only reliable fix: no amount of waiting on this side changes what a
   * listener over there has already heard.
   */
  let answering = null
  const sendTurn = (msg) => send({ ...msg, ask: answering })

  /**
   * Asking the browser for something and waiting for the answer.
   *
   * Every other tool here pushes — a panel, a blade, a retint — and never needs
   * a reply. The camera is the exception: the hardware is over there and the
   * model is here, so a frame has to come back. Correlated by id because a turn
   * can have more than one request in flight, and timed out because a browser
   * that has been closed mid-question would otherwise hang the turn until the
   * two-minute idle timer noticed.
   */
  const waiting = new Map()
  let asks = 0

  const ask = (kind, args, timeoutMs = 20_000) =>
    new Promise((resolve, reject) => {
      if (socket.readyState !== socket.OPEN) {
        return reject(new Error('the interface is not connected'))
      }
      const id = `q${++asks}`
      const timer = setTimeout(() => {
        waiting.delete(id)
        reject(new Error('the interface did not answer in time'))
      }, timeoutMs)
      waiting.set(id, { resolve, timer })
      send({ type: kind, id, ...args })
    })

  /**
   * Announcing a tool on the HUD, once, and only if it actually runs.
   *
   * A tool_use block surfaces twice — as a partial stream event and again on
   * the completed assistant message — so ids are remembered. The harder part
   * is timing, because a refused tool that lights the badge, plays the sound
   * and provokes a "working on it" line, for work that never happens, reads as
   * a bug on camera.
   *
   * The SDK's order is: the block starts streaming, then canUseTool is asked,
   * then the tool runs. So nothing is known at content_block_start. Announcing
   * from inside canUseTool would know the verdict but miss tools entirely —
   * measured on this SDK, the callback is consulted only for calls the CLI
   * hasn't already settled, so a `Bash: echo` its own classifier waves through
   * never reaches us at all.
   *
   * So: announce immediately for anything decideTool permits, since those run.
   * Hold the rest, and let the tool_result settle it — a refusal comes back as
   * is_error, anything else really did execute and has earned its badge, a
   * beat late. Nothing is ever announced for work that didn't happen.
   */
  const seenTools = new Set()
  const heldTools = new Map()

  /**
   * Resolves when the turn in flight has actually finished.
   *
   * Waiting on session.interrupt() alone is not enough. It resolves when the
   * agent has been *told* to stop, not when it has, so the last tokens of the
   * abandoned answer are still on their way — and since nothing on the wire
   * identifies which question a delta belongs to, they land on the next turn's
   * listener. Measured: ask for ALPHA, interrupt, ask for BRAVO, and BRAVO's
   * answer arrives as "ALPHA\nBRAVO".
   *
   * The SDK emits exactly one `result` per turn, so that is the boundary worth
   * waiting for. Raced against a timeout because a turn that never reports one
   * must not wedge the conversation for ever — a stray word is a blemish, a
   * deadlocked assistant is not.
   */
  let settling = Promise.resolve()
  let finishTurn = null

  const turnFinished = () =>
    new Promise((resolve) => {
      finishTurn = resolve
    })

  /**
   * A brief pause so the abandoned turn's frames are tagged with the OLD id
   * before the new one is adopted. Short, because correctness now comes from
   * the tag rather than from the wait — this only has to cover the gap, not
   * outlast the whole turn.
   */
  const SETTLE_CAP_MS = 400

  const announceTool = (id, name) => {
    if (!name || (id && seenTools.has(id))) return
    if (id) seenTools.add(id)
    // The display tool isn't work being done, it's the HUD drawing itself —
    // announcing it would put "jarvis · display" in the tool badge and trigger
    // a "working on it" filler for something already on screen.
    if (name === 'mcp__jarvis__display') return
    // The ui_* tools are the same case one step further: retinting the
    // interface is the interface talking about itself, not work being done for
    // the user, and the badge would be describing the very thing they can see.
    if (name.startsWith('mcp__jarvis_ui__')) return
    if (decideTool(name)) return sendTurn({ type: 'tool', name })
    if (id) heldTools.set(id, name)
  }

  const settleTool = (id, failed) => {
    const name = heldTools.get(id)
    if (name === undefined) return
    heldTools.delete(id)
    if (!failed) sendTurn({ type: 'tool', name })
  }

  const session = query({ prompt: userMessages(), options: agentOptions({ send, ask, lane: 'large' }) })

  // Pump the session's output stream to the browser for as long as it lives.
  ;(async () => {
    try {
      for await (const msg of session) {
        if (process.env.JARVIS_DEBUG === '1') {
          console.log('[msg]', msg.type, msg.event?.type ?? '')
        }

        switch (msg.type) {
          // Raw Anthropic stream events, surfaced by includePartialMessages.
          // This is the ONLY place spoken text arrives: there is no top-level
          // text_delta message in the SDK union and the 'assistant' message
          // carries no deltas either. Turn includePartialMessages off and
          // JARVIS goes completely mute.
          case 'stream_event': {
            const ev = msg.event
            if (
              ev?.type === 'content_block_delta' &&
              ev.delta?.type === 'text_delta' &&
              ev.delta.text
            ) {
              sendTurn({ type: 'text', delta: ev.delta.text })
            }
            if (
              ev?.type === 'content_block_start' &&
              ev.content_block?.type === 'tool_use'
            ) {
              announceTool(ev.content_block.id, ev.content_block.name)
            }
            break
          }

          case 'assistant': {
            // Fallback for builds that emit whole assistant messages rather
            // than partial events. Deduped against the stream_event path.
            for (const block of msg.content ?? msg.message?.content ?? []) {
              if (block.type === 'tool_use') {
                announceTool(block.id, block.name)
              }
            }
            break
          }

          case 'user': {
            // Tool results come back as a user message. This is the only place
            // a held announcement can be resolved: a refused tool arrives with
            // is_error set and stays off the HUD, anything else ran.
            const blocks = msg.message?.content
            if (!Array.isArray(blocks)) break
            for (const block of blocks) {
              if (block?.type === 'tool_result') {
                settleTool(block.tool_use_id, block.is_error === true)
              }
            }
            break
          }

          case 'result':
            // A result is not automatically a success. The error subtypes
            // carry no `result` field at all, so reporting them as 'done' with
            // empty text is indistinguishable from a turn that simply had
            // nothing to say — the HUD stops spinning and JARVIS stands there
            // silent. Say what happened instead.
            if (msg.subtype === 'success') {
              sendTurn({
                type: 'done',
                text: msg.result ?? '',
                costUsd: msg.total_cost_usd ?? null,
              })
            } else {
              console.error(
                `[jarvis] turn failed: ${msg.subtype}`,
                msg.errors ?? '',
              )
              sendTurn({
                type: 'error',
                message: RESULT_FAILURES[msg.subtype] ?? RESULT_FAILURES.default,
              })
            }
            // Whatever was waiting on this turn to finish can go now. This is
            // the only place a turn is genuinely over.
            finishTurn?.()
            finishTurn = null
            // One turn's tool ids are never referred to again, and these
            // otherwise grow for as long as the socket is open.
            seenTools.clear()
            heldTools.clear()
            break

          case 'system':
            if (msg.subtype === 'init') {
              // Servers report 'pending' until first use — they connect
              // lazily — so only drop the ones that are actually unusable.
              const usable = (msg.mcp_servers ?? [])
                .filter((s) => s.status !== 'needs-auth' && s.status !== 'failed')
                .map((s) => s.name)
              send({ type: 'ready', servers: usable })
              console.log(`[jarvis] ${usable.length} MCP servers available`)
            }
            break
        }
      }
    } catch (err) {
      console.error('[jarvis] session error:', err)
      send({ type: 'error', message: String(err?.message ?? err) })
      // The stream is finished either way — nothing will ever be read from it
      // again. Leaving the socket open would leave the client believing it has
      // a working bridge, and every later question would hang for ever waiting
      // on a pump that has already stopped. Close it so it reconnects.
      closed = true
      deliver?.(null)
      session.close?.()
      socket.close()
    }
  })()

  socket.on('message', (raw) => {
    let msg
    try {
      msg = JSON.parse(raw.toString())
    } catch {
      return
    }

    if (msg.type === 'ask' && typeof msg.text === 'string') {
      /**
       * Queued behind any interrupt that is still settling.
       *
       * A barge-in is two messages in quick succession — interrupt, then the
       * new question — and session.interrupt() is asynchronous. Delivering the
       * question the instant it arrives means the agent can still be winding
       * down the previous turn, so its last tokens are emitted after the new
       * one has begun and land on the new turn's listener. Measured: ask "one",
       * interrupt, ask "two", and the answer to "two" comes back as "One."
       *
       * Waiting costs nothing when nothing is interrupting — the chain is an
       * already-resolved promise — and removes the cross-talk when there is.
       */
      const text = msg.text
      const id = typeof msg.id === 'string' ? msg.id : null
      void settling.then(() => {
        answering = id
        if (deliver) {
          const resolve = deliver
          deliver = null
          resolve(text)
        } else {
          inbox.push(text)
        }
      })
    }

    if (msg.type === 'reply' && typeof msg.id === 'string') {
      const slot = waiting.get(msg.id)
      if (slot) {
        waiting.delete(msg.id)
        clearTimeout(slot.timer)
        slot.resolve(msg)
      }
    }

    if (msg.type === 'interrupt') {
      // Held so the next question can wait for it rather than racing it.
      const stopped = turnFinished()
      settling = Promise.resolve(session.interrupt?.())
        .catch(() => {})
        .then(() =>
          Promise.race([
            stopped,
            new Promise((r) => setTimeout(r, SETTLE_CAP_MS)),
          ]),
        )
    }
  })

  socket.on('close', () => {
    console.log('[jarvis] client disconnected')
    closed = true
    deliver?.(null)
    session.close?.()
  })
})
