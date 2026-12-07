/**
 * Offline neural speech with Piper, the voice of last resort that never runs
 * out.
 *
 * ElevenLabs is metered and Groq's voice allows a hundred sentences a day, so
 * a long conversation used to end in the Windows system voice — the robotic
 * one. Piper runs on this PC (scripts/get-piper.ps1 puts it in .mino/piper),
 * needs no account, and makes a sentence in well under a second. It also has a
 * Kiswahili voice, which the cloud fallback does not.
 *
 *   English   — MINO_PIPER_VOICE    (default en_GB-alan-medium)
 *   Kiswahili — MINO_PIPER_VOICE_SW (default sw_CD-lanfrica-medium)
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '.mino', 'piper')
const EXE = join(DIR, 'piper', 'piper.exe')
const voice = (name) => join(DIR, 'voices', `${name}.onnx`)
const EN = process.env.MINO_PIPER_VOICE || 'en_GB-alan-medium'
const SW = process.env.MINO_PIPER_VOICE_SW || 'sw_CD-lanfrica-medium'

/** Words common in Kiswahili and rare in English: enough to pick the voice. */
const SWAHILI = /\b(na|ya|wa|za|kwa|ni|habari|asante|sana|ndiyo|hapana|karibu|mimi|wewe|yeye|sisi|nini|gani|leo|kesho|jana|sasa|tafadhali|sawa|bwana|kweli|hii|hiyo|kuna|hakuna|kwenye|lakini|pia|nzuri|samahani|siku|kazi|nyumbani|rafiki|mambo|poa|nime\w*|ume\w*|ame\w*|tume\w*)\b/gi

/** Does this passage read as predominantly Kiswahili? A fifth of the words
 *  matching the Swahili list is enough. Shared with the bridge so English-only
 *  engines (VoiceStudio's KittenTTS) can hand Swahili to Piper instead. */
export function looksSwahili(text) {
  const words = String(text).split(/\s+/).filter(Boolean).length || 1
  const hits = (String(text).match(SWAHILI) || []).length
  return hits / words >= 0.2
}

export function piperVoiceFor(text) {
  return looksSwahili(text) && existsSync(voice(SW)) ? SW : EN
}

export const piperAvailable = () => existsSync(EXE) && existsSync(voice(EN))

/** One passage to WAV bytes. */
export function piperSpeak(text, { timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!piperAvailable()) return reject(new Error('Piper is not installed (scripts/get-piper.ps1).'))
    const out = join(tmpdir(), `mino-piper-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.wav`)
    const child = spawn(EXE, ['--model', voice(piperVoiceFor(text)), '--output_file', out, '--length_scale', '1.05', '--sentence_silence', '0.15'], {
      cwd: join(DIR, 'piper'),
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'pipe'],
    })
    let err = ''
    child.stderr.on('data', (d) => (err += d))
    const timer = setTimeout(() => child.kill(), timeoutMs)
    child.once('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.once('close', async (code) => {
      clearTimeout(timer)
      try {
        if (code !== 0) throw new Error(err.trim().split('\n').pop() || `piper exited ${code}`)
        resolve(await readFile(out))
      } catch (e) {
        reject(e)
      } finally {
        unlink(out).catch(() => {})
      }
    })
    child.stdin.end(String(text).replace(/\s+/g, ' ').trim() + '\n')
  })
}
