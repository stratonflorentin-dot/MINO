/**
 * Instant replies: the simple things answered locally in ~0.1 s, with no
 * model call — time and date, volume, media keys, locking the PC, opening a
 * known app, and Voice ID enrollment. Idea from OpenUltron's instant local path.
 *
 * Every pattern must match the WHOLE utterance (give or take "please", "MINO",
 * "sir"), so "open chrome and search for flights" still goes to the brain.
 */
import { spawn } from 'node:child_process'
import { execute } from './groq.mjs'
import { startEnroll, cancelEnroll, enrollState, forgetVoice, modelReady, voiceIdActive, ENROLL_CLIPS } from './voiceid.mjs'

const ENROLL_LINES = [
  'MINO, what is the weather like today in Dar es Salaam?',
  'MINO, open my email and read me the latest message.',
  'MINO, remind me in ten minutes to call my brother.',
]

const FILLER = /\b(please|tafadhali|mino|sir|bwana|for me|now|sasa|hey|ok(ay)?|can you|could you|naomba)\b/gi
const clean = (t) => ` ${t.toLowerCase().replace(/[?.!,]/g, ' ').replace(FILLER, ' ').replace(/\s+/g, ' ').trim()} `
const isSw = (t) => /\b(saa|sauti|fungua|funga|zima|leo|tarehe|wimbo|ongeza|punguza|jifunze|sahau|ngapi|yangu)\b/i.test(t)

function key(code) {
  const script = `(New-Object -ComObject WScript.Shell).SendKeys([char]${code})`
  spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script], { windowsHide: true, detached: true, stdio: 'ignore' }).unref()
}
const times = (n, code) => { for (let i = 0; i < n; i++) key(code) }

function swTime(d) {
  const h = d.getHours(), m = d.getMinutes()
  const swHour = ((h + 6) % 12) || 12
  const part = h >= 4 && h < 12 ? 'asubuhi' : h < 16 ? 'mchana' : h < 19 ? 'jioni' : 'usiku'
  return `Ni saa ${swHour}${m ? ` na dakika ${m}` : ' kamili'} ${part}, bwana.`
}

let enrollSeen = 0
let enrollTimer = null

/** @returns {Promise<string|null>} a spoken reply, or null to let the brain answer. */
export async function instantReply(text) {
  const t = clean(text)
  const sw = isSw(text)

  // ---- Voice ID enrollment --------------------------------------------------
  const st = enrollState()
  if (st) {
    if (/ (stop|cancel|acha|sitisha)\b/.test(t)) { cancelEnroll(); return sw ? 'Sawa, nimeacha kujifunza sauti.' : 'Okay, I stopped learning your voice.' }
    if (st.have === enrollSeen) return `${sw ? 'Sikukusikia vizuri. Sema tena' : 'I did not catch that clearly. Please say again'}: ${ENROLL_LINES[st.have]}`
    enrollSeen = st.have
    return `${sw ? 'Vizuri. Sasa sema' : 'Good. Now say'}: ${ENROLL_LINES[st.have]}`
  }
  if (enrollSeen) {
    enrollSeen = 0
    clearTimeout(enrollTimer)
    if (voiceIdActive()) return sw ? 'Tayari, nimeijua sauti yako. Sasa nitakusikiliza wewe peke yako.' : 'Done, sir. I know your voice now, and I will answer only you.'
  }
  // Loose on purpose: people say it many ways ("study my voice", "can you get
  // to know my voice", "recognise my voice"), and speech-to-text garbles it.
  const wantsLearn = (/ (my|me|the owner's) ?voice\b/.test(t) && / (learn|learning|study|studying|remember|save|enrol+|register|train|know|recogni[sz]e|memori[sz]e|record|capture|teach|identify|listen to) /.test(t))
    || / (jifunze|soma|kumbuka|tambua|rekodi|ijue|uijue|hifadhi) (sauti yangu|sauti)\b/.test(t) || / sauti yangu (ijue|jifunze|kumbuka) /.test(t)
  if (wantsLearn && !/ (forget|delete|reset|clear|sahau|futa) /.test(t)) {
    if (!modelReady()) return 'The voice model is missing, so I cannot learn your voice yet.'
    startEnroll()
    enrollSeen = 0
    clearTimeout(enrollTimer)
    // A face that never sends audio would leave enrollment stuck on for ever.
    enrollTimer = setTimeout(() => { if (enrollState()) { cancelEnroll(); enrollSeen = 0 } }, 3 * 60_000)
    return `${sw ? `Sawa. Nitajifunza sauti yako kwa sentensi ${ENROLL_CLIPS}. Sema` : `Okay. I will learn your voice from ${ENROLL_CLIPS} sentences, with no one else talking. Say`}: ${ENROLL_LINES[0]}`
  }
  if (/ (forget|delete|reset|clear) my voice /.test(t) || / sahau sauti yangu /.test(t)) {
    forgetVoice()
    return sw ? 'Sawa, nimesahau sauti yako. Nitamsikiliza kila mtu.' : 'Done. I forgot your voice, so I will listen to everyone again.'
  }

  // ---- Time and date ----------------------------------------------------------
  const now = new Date()
  if (/^ (what('s| is)? (the )?time( is it)?|what time is it|time|tell me the time) $/.test(t) || /^ (ni )?saa ngapi( sasa)? $/.test(t)) {
    return sw ? swTime(now) : `It's ${now.toLocaleTimeString('en-GB', { hour: 'numeric', minute: '2-digit', hour12: true })}, sir.`
  }
  if (/^ (what('s| is)? (the |today's )?date( today)?|what day is (it|today)|what's today) $/.test(t) || /^ leo ni (tarehe|siku) (ngapi|gani) $/.test(t)) {
    return sw
      ? `Leo ni ${now.toLocaleDateString('sw-TZ', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}.`
      : `Today is ${now.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}.`
  }

  // ---- Volume and media (Windows virtual keys) ------------------------------
  if (/^ ((turn|volume) up( the volume)?|(raise|increase) (the )?volume|louder|volume up) $/.test(t) || /^ ongeza sauti $/.test(t)) { times(5, 175); return sw ? 'Nimeongeza sauti.' : 'Volume up.' }
  if (/^ ((turn|volume) down( the volume)?|(lower|decrease|reduce) (the )?volume|quieter|softer|volume down) $/.test(t) || /^ punguza sauti $/.test(t)) { times(5, 174); return sw ? 'Nimepunguza sauti.' : 'Volume down.' }
  if (/^ (mute|unmute|mute (the )?(sound|volume|audio)) $/.test(t) || /^ zima sauti $/.test(t)) { key(173); return sw ? 'Sawa.' : 'Done.' }
  if (/^ (pause|play|resume|pause (the )?(music|song|video)|play (the )?(music|song)|resume (the )?(music|song)) $/.test(t) || /^ (simamisha|endelea na) wimbo $/.test(t)) { key(179); return sw ? 'Sawa.' : 'Done.' }
  if (/^ (next|skip)( (song|track))?( song| track)? $/.test(t) || /^ wimbo unaofuata $/.test(t)) { key(176); return sw ? 'Wimbo unaofuata.' : 'Next track.' }
  if (/^ (previous|last|go back)( (song|track))? $/.test(t) || /^ wimbo uliopita $/.test(t)) { key(177); return sw ? 'Wimbo uliopita.' : 'Previous track.' }

  // ---- Lock the PC --------------------------------------------------------------
  if (/^ lock (the |my )?(pc|computer|screen|laptop) $/.test(t) || /^ funga (kompyuta|skrini) $/.test(t)) {
    spawn('rundll32.exe', ['user32.dll,LockWorkStation'], { windowsHide: true, detached: true, stdio: 'ignore' }).unref()
    return sw ? 'Nimefunga kompyuta.' : 'Locking the computer.'
  }

  // ---- Open a known app ---------------------------------------------------------
  const APP_WORDS = { notepad: 'notepad', calculator: 'calculator', calc: 'calculator', chrome: 'chrome', 'google chrome': 'chrome', edge: 'edge', 'file explorer': 'explorer', explorer: 'explorer', files: 'explorer', settings: 'settings', 'vs code': 'vscode', vscode: 'vscode', 'visual studio code': 'vscode', terminal: 'terminal', 'phone link': 'phone_link' }
  const open = t.match(/^ (?:open|launch|start|fungua) (?:the |my )?(.+?)(?: app)? $/)
  if (open && APP_WORDS[open[1]]) {
    try {
      await execute('pc_open_app', { app: APP_WORDS[open[1]] })
      return sw ? `Nimefungua ${open[1]}.` : `Opening ${open[1]}.`
    } catch { return null }
  }
  return null
}
