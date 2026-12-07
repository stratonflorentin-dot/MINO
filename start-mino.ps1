<#
.SYNOPSIS
    One click: MINO's brain, MINO's face, then MINO's window.

.DESCRIPTION
    The desktop shortcut used to open Chrome at localhost:5173 and nothing else,
    so it worked only when both processes happened to be running already - and
    when they were not it failed silently, showing an interface that could not
    hear or answer anything. This starts whatever is missing, waits until it is
    actually answering, and only then opens the window.

    Both processes are left running afterwards. MINO is meant to stay up, and a
    shortcut that killed the brain when the window closed would only make the
    next launch slow.

.NOTES
    Launched hidden from Desktop\MINO.lnk, so nothing written to the console is
    ever read. Success is silent - the window opening is the confirmation - and
    failure says so in a message box instead.
#>

$ErrorActionPreference = 'Stop'
$ProjectDir = Split-Path -Parent $PSCommandPath
$BridgePort = 8787
$FacePort = 5173
$FaceUrl = "http://localhost:$FacePort"

function Test-Port([int]$Port) {
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    # ConnectAsync with a short wait rather than Test-NetConnection, which
    # probes by ICMP first and takes seconds to admit a port is closed.
    $null = $client.ConnectAsync('127.0.0.1', $Port).Wait(750)
    return $client.Connected
  } catch {
    return $false
  } finally {
    $client.Close()
  }
}

function Start-Hidden([string]$Command) {
  # WScript.Shell rather than Start-Process -WindowStyle Hidden: the latter
  # still paints a console for a frame, and from a desktop shortcut that flash
  # is the only the user ever sees of the plumbing.
  $shell = New-Object -ComObject WScript.Shell
  $null = $shell.Run($Command, 0, $false)
}

function Wait-Until([string]$What, [scriptblock]$Probe, [int]$Seconds) {
  $deadline = (Get-Date).AddSeconds($Seconds)
  while ((Get-Date) -lt $deadline) {
    if (& $Probe) { Write-Host "  $What is answering"; return $true }
    Start-Sleep -Milliseconds 500
  }
  Write-Host "  $What did not answer within $Seconds seconds"
  return $false
}

function Fail([string]$Message) {
  Write-Host "  FAILED: $Message"
  try {
    Add-Type -AssemblyName System.Windows.Forms
    $null = [System.Windows.Forms.MessageBox]::Show($Message, 'MINO could not start', 'OK', 'Warning')
  } catch { }
  exit 1
}

Write-Host 'MINO'

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { $node = 'C:\Program Files\nodejs\node.exe' }
if (-not (Test-Path -LiteralPath $node)) {
  Fail 'Node.js was not found. Install it from nodejs.org, then try again.'
}

# -- the brain ---------------------------------------------------------------
# run-mino-bridge.ps1 is the launcher that carries the project's own settings:
# it reads .env.local for the keys and enables local writes. Starting node on
# server.mjs directly here would launch MINO with no voice and no hands.
$bridgeReady = $true
if (Test-Port $BridgePort) {
  Write-Host "  bridge already running on $BridgePort"
} else {
  Write-Host "  starting the bridge on $BridgePort"
  Start-Hidden "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$ProjectDir\run-mino-bridge.ps1`""
  $bridgeReady = Wait-Until 'bridge' {
    try { (Invoke-RestMethod -Uri "http://localhost:$BridgePort/health" -TimeoutSec 2).ok -eq $true } catch { $false }
  } 60
}

# -- the voice ---------------------------------------------------------------
# MINO's free on-device speech server, which the bridge prefers over the
# metered cloud voices. Deliberately not fatal: with it down the bridge still
# speaks through Piper and ElevenLabs, so a missing voice is quieter, not mute.
$VoicePort = 3900
if (Test-Port $VoicePort) {
  Write-Host "  voice already running on $VoicePort"
} else {
  Write-Host "  starting the voice on $VoicePort"
  Start-Hidden "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$ProjectDir\run-mino-voicestudio.ps1`""
  $null = Wait-Until 'voice' {
    try { (Invoke-RestMethod -Uri "http://localhost:$VoicePort/health" -TimeoutSec 2).status -eq 'ok' } catch { $false }
  } 120
}

# -- the face ----------------------------------------------------------------
$faceReady = $true
if (Test-Port $FacePort) {
  Write-Host "  face already running on $FacePort"
} else {
  Write-Host "  starting the face on $FacePort"
  Start-Hidden "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$ProjectDir\run-mino-face.ps1`""
  $faceReady = Wait-Until 'face' {
    try { (Invoke-WebRequest -Uri $FaceUrl -TimeoutSec 2 -UseBasicParsing).StatusCode -eq 200 } catch { $false }
  } 90
}

if (-not $faceReady) {
  Fail "The interface did not come up on port $FacePort. Check that `"$ProjectDir\run-mino-face.ps1`" runs without error."
}

# -- the window --------------------------------------------------------------
# A real browser window, not an embedded pane: preview panes block the
# microphone, which leaves MINO looking alive and permanently deaf.
$browser = @(
  "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
  "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
  "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe",
  "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
  "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe"
) | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1

# An already-open window is brought forward rather than duplicated. A second
# window is a second MINO: it hears the same wake word and answers at the same
# moment, so the two of them talk over each other. The page elects one of itself
# when that happens anyway, but not opening the duplicate beats opening it and
# then muting it. Matched on the title from index.html, with or without the
# suffix a normal browser tab adds.
$open = Get-Process | Where-Object { $_.MainWindowTitle -like 'M.I.N.O.*' } | Select-Object -First 1

if ($open) {
  Write-Host '  MINO is already open - bringing that window to the front'
  $shell = New-Object -ComObject WScript.Shell
  $null = $shell.AppActivate($open.Id)
} elseif ($browser) {
  Write-Host "  opening $(Split-Path -Leaf $browser)"
  Start-Process -FilePath $browser -ArgumentList "--app=$FaceUrl", '--start-maximized'
} else {
  Write-Host '  no Chrome or Edge found - using the default browser'
  Start-Process $FaceUrl
}

if (-not $bridgeReady) {
  # The window is open and the face is fine, so this is worth saying rather
  # than swallowing: without the brain MINO hears nothing and answers nothing.
  try {
    Add-Type -AssemblyName System.Windows.Forms
    $null = [System.Windows.Forms.MessageBox]::Show(
      "MINO's interface is open, but the brain on port $BridgePort did not answer.`n`nHe will look alive and stay silent. Check that run-mino-bridge.ps1 starts cleanly.",
      'MINO started without its brain', 'OK', 'Warning')
  } catch { }
}

Write-Host '  done'
