# Starts MINO's local speech backend on 127.0.0.1:3900.
#
# This is MINO's free, on-device voice: bridge/server.mjs POSTs sentences to the
# OpenAI-compatible endpoint here and gets audio back, ahead of the metered
# ElevenLabs voice (see the free-first cascade in bridge/server.mjs). If this
# server is not running MINO still speaks for free via Piper — this just adds
# the nicer VoiceStudio timbre.
#
# Two installs are supported, tried in order:
#   1. The installed VoiceStudio desktop app. Its private runtime under
#      %APPDATA%\VoiceStudio is self-contained and is what a normal install
#      ships; this is the copy the app itself starts on 3900.
#   2. A source checkout under .mino\voicestudio (bun run setup:api), run
#      through uv's pinned CPython 3.11 (system Python 3.13 is too new for the
#      ML stack).
#
# start-mino.ps1 calls this so MINO's voice comes up with him. Add it to
# sign-in next to run-mino-bridge.ps1 as well to have the voice up at boot.
param([int]$Port = 3900)

$ErrorActionPreference = 'Stop'
$ProjectDir = Split-Path -Parent $PSCommandPath

function Test-Port([int]$Number) {
  $client = New-Object System.Net.Sockets.TcpClient
  try { $null = $client.ConnectAsync('127.0.0.1', $Number).Wait(750); return $client.Connected }
  catch { return $false } finally { $client.Close() }
}

function Wait-Health([int]$Number, [int]$Seconds) {
  $deadline = (Get-Date).AddSeconds($Seconds)
  while ((Get-Date) -lt $deadline) {
    try {
      if ((Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$Number/health" -TimeoutSec 2).StatusCode -eq 200) { return $true }
    } catch { }
    Start-Sleep -Milliseconds 500
  }
  return $false
}

if (Test-Port $Port) {
  Write-Host "  VoiceStudio is already up on $Port"
  return
}

# CPU inference (no NVIDIA driver assumed), and the multi-GB model cache kept
# off C:, which is nearly full. A short root keeps the HuggingFace blob paths
# well under Windows' 260-char MAX_PATH limit.
$CacheDir = 'D:\mino-cache\hf'
New-Item -ItemType Directory -Force -Path $CacheDir | Out-Null
$env:OMNIVOICE_TORCH_VARIANT = 'cpu'
$env:OMNIVOICE_DEVICE = 'cpu'
$env:OMNIVOICE_CACHE_DIR = $CacheDir
$env:HF_HOME = $CacheDir
$env:HF_HUB_CACHE = $CacheDir

# -- 1. the installed desktop app --------------------------------------------
$AppProject = Join-Path $env:APPDATA 'VoiceStudio\runtime\project'
$AppPython = Join-Path $AppProject '.venv\Scripts\python.exe'
if ((Test-Path -LiteralPath $AppPython) -and (Test-Path -LiteralPath (Join-Path $AppProject 'backend\main.py'))) {
  Start-Process -FilePath $AppPython `
    -ArgumentList '-m', 'uvicorn', 'main:app', '--app-dir', 'backend', '--host', '127.0.0.1', '--port', "$Port" `
    -WorkingDirectory $AppProject -WindowStyle Hidden
  # A cold start loads the engine's model before it answers health; a warm one
  # is seconds. Budget generously and report rather than hang.
  if (Wait-Health $Port 120) { Write-Host "  VoiceStudio is up on $Port"; return }
  Write-Warning "  VoiceStudio (installed app) did not answer health on $Port — trying the source checkout"
}

# -- 2. the source checkout --------------------------------------------------
$VsDir = Join-Path $ProjectDir '.mino\voicestudio'
$Uv = Join-Path $env:USERPROFILE '.local\bin\uv.exe'
if (-not (Test-Path -LiteralPath $Uv)) { Write-Warning "  uv not found at $Uv — VoiceStudio not started"; return }
if (-not (Test-Path -LiteralPath $VsDir)) { Write-Warning "  VoiceStudio not installed at $VsDir"; return }

# UV_PYTHON pins the interpreter uv already extracted, sidestepping the
# Windows "minor version link" bug that breaks `uv python install` here.
$env:UV_PYTHON = Join-Path $env:APPDATA 'uv\python\cpython-3.11.17-windows-x86_64-none\python.exe'

Set-Location -LiteralPath $VsDir
& $Uv 'run' '--no-sync' 'uvicorn' 'main:app' '--app-dir' 'backend' '--host' '127.0.0.1' '--port' "$Port"
