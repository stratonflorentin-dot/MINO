/**
 * Seeing and operating the Windows desktop: screenshots, mouse, keyboard,
 * windows. The pieces that let MINO use any program, not only the handful the
 * fixed tools name.
 *
 * Everything runs through one PowerShell invocation per action, with the
 * process marked DPI-aware first. Without that, on a display scaled to 125% or
 * 150% the capture and the cursor work in different coordinate systems and
 * every click lands short of its target.
 *
 * Screenshots are shrunk to at most MAX_WIDTH before the model sees them, to
 * keep image tokens sane; the model gives coordinates in that shrunken image
 * and they are scaled back up here, so it never has to know the real size.
 */

import { spawn } from 'node:child_process'
import { readFile, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const MAX_WIDTH = 1280

/** Remembered from the last screenshot: real pixels per screenshot pixel. */
let scale = 1
let origin = { x: 0, y: 0 }

const PRELUDE = [
  "$ErrorActionPreference='Stop'",
  'Add-Type -AssemblyName System.Windows.Forms',
  'Add-Type -AssemblyName System.Drawing',
  `Add-Type -Namespace Mino -Name U -MemberDefinition '
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
[DllImport("user32.dll")] public static extern void mouse_event(uint f, uint x, uint y, int d, System.UIntPtr e);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr h);
[DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr h, int c);
[DllImport("user32.dll")] public static extern bool IsIconic(System.IntPtr h);
'`,
  '[void][Mino.U]::SetProcessDPIAware()',
].join('\n')

function powershell(script, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(`${PRELUDE}\n${script}`, 'utf16le').toString('base64')
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`Desktop action timed out after ${timeoutMs / 1000}s.`))
    }, timeoutMs)
    child.once('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve(out.trim())
      else reject(new Error(err.trim().split('\n')[0] || `PowerShell exited with ${code}.`))
    })
  })
}

/** A string literal PowerShell will not interpolate. */
const lit = (s) => `'${String(s).replace(/'/g, "''")}'`

/** Text as SendKeys reads it literally: its metacharacters wrapped in braces. */
export function sendKeysLiteral(text) {
  return String(text)
    .replace(/[+^%~(){}[\]]/g, (c) => `{${c}}`)
    .replace(/\r?\n/g, '{ENTER}')
}

/** The whole virtual desktop (every monitor), shrunk, as PNG bytes. */
export async function screenshot() {
  const file = join(tmpdir(), `mino-screen-${Date.now()}.png`)
  const info = await powershell(`
$b=[Windows.Forms.SystemInformation]::VirtualScreen
$full=New-Object Drawing.Bitmap $b.Width,$b.Height
$g=[Drawing.Graphics]::FromImage($full)
$g.CopyFromScreen($b.Left,$b.Top,0,0,$full.Size)
$p=[Windows.Forms.Cursor]::Position
$w=[Math]::Min(${MAX_WIDTH},$b.Width); $h=[int]($b.Height*$w/$b.Width)
$small=New-Object Drawing.Bitmap $w,$h
$s=[Drawing.Graphics]::FromImage($small)
$s.InterpolationMode='HighQualityBicubic'
$s.DrawImage($full,0,0,$w,$h)
$small.Save(${lit(file)},[Drawing.Imaging.ImageFormat]::Png)
$g.Dispose();$s.Dispose();$full.Dispose();$small.Dispose()
"$($b.Left) $($b.Top) $($b.Width) $($b.Height) $w $h $($p.X) $($p.Y)"`)
  const [left, top, width, height, w, h, cx, cy] = info.split(/\s+/).map(Number)
  scale = width / w
  origin = { x: left, y: top }
  const data = await readFile(file)
  await unlink(file).catch(() => {})
  return {
    data,
    width: w,
    height: h,
    cursor: { x: Math.round((cx - left) / scale), y: Math.round((cy - top) / scale) },
    realWidth: width,
    realHeight: height,
  }
}

const toReal = (x, y) => ({ x: Math.round(origin.x + x * scale), y: Math.round(origin.y + y * scale) })

const BUTTONS = {
  left: [0x0002, 0x0004],
  right: [0x0008, 0x0010],
  middle: [0x0020, 0x0040],
}

export async function click({ x, y, button = 'left', count = 1 }) {
  const p = toReal(x, y)
  const [down, up] = BUTTONS[button] ?? BUTTONS.left
  const press = `[Mino.U]::mouse_event(${down},0,0,0,[UIntPtr]::Zero);Start-Sleep -Milliseconds 30;[Mino.U]::mouse_event(${up},0,0,0,[UIntPtr]::Zero)`
  const presses = Array.from({ length: Math.max(1, Math.min(3, count)) }, () => press).join(';Start-Sleep -Milliseconds 60;')
  await powershell(`[void][Mino.U]::SetCursorPos(${p.x},${p.y});Start-Sleep -Milliseconds 60;${presses}`)
}

export async function moveMouse({ x, y }) {
  const p = toReal(x, y)
  await powershell(`[void][Mino.U]::SetCursorPos(${p.x},${p.y})`)
}

export async function drag({ fromX, fromY, toX, toY }) {
  const a = toReal(fromX, fromY)
  const b = toReal(toX, toY)
  const steps = 12
  const moves = Array.from({ length: steps }, (_, i) => {
    const t = (i + 1) / steps
    return `[void][Mino.U]::SetCursorPos(${Math.round(a.x + (b.x - a.x) * t)},${Math.round(a.y + (b.y - a.y) * t)});Start-Sleep -Milliseconds 15`
  }).join(';')
  await powershell(`[void][Mino.U]::SetCursorPos(${a.x},${a.y});Start-Sleep -Milliseconds 50;[Mino.U]::mouse_event(2,0,0,0,[UIntPtr]::Zero);Start-Sleep -Milliseconds 80;${moves};[Mino.U]::mouse_event(4,0,0,0,[UIntPtr]::Zero)`)
}

export async function scroll({ x, y, amount }) {
  const move = x != null && y != null ? (() => { const p = toReal(x, y); return `[void][Mino.U]::SetCursorPos(${p.x},${p.y});` })() : ''
  // One notch is 120; positive scrolls up, negative down.
  await powershell(`${move}[Mino.U]::mouse_event(0x0800,0,0,${Math.round(amount * 120)},[UIntPtr]::Zero)`)
}

/** Raw SendKeys syntax: "^c", "%{F4}", "{ENTER}", "^+{ESC}". */
export async function sendKeys(keys) {
  await powershell(`[Windows.Forms.SendKeys]::SendWait(${lit(keys)})`)
}

export async function typeText(text) {
  await sendKeys(sendKeysLiteral(text))
}

/** Start anything Windows can start: an app name, an exe, a file, a folder, a URL. */
export async function open(target, args) {
  const argList = args ? ` -ArgumentList ${lit(args)}` : ''
  await powershell(`Start-Process -FilePath ${lit(target)}${argList}`)
}

export async function listWindows() {
  return powershell(`Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } | Sort-Object ProcessName | ForEach-Object { "$($_.ProcessName) [$($_.Id)]: $($_.MainWindowTitle)" }`)
}

/** Bring the first window whose title or process name contains `match` to the front. */
export async function focusWindow(match) {
  return powershell(`
$m=${lit(match)}
$p=Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and ($_.MainWindowTitle -like "*$m*" -or $_.ProcessName -like "*$m*") } | Select-Object -First 1
if (-not $p) { throw "No open window matches '$m'." }
if ([Mino.U]::IsIconic($p.MainWindowHandle)) { [void][Mino.U]::ShowWindow($p.MainWindowHandle, 9) }
(New-Object -ComObject WScript.Shell).AppActivate($p.Id) | Out-Null
[void][Mino.U]::SetForegroundWindow($p.MainWindowHandle)
"$($p.ProcessName): $($p.MainWindowTitle)"`)
}
