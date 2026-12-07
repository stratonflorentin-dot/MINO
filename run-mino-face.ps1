# Serves MINO's interface: the desktop window, and the phone.
#
# The dev server rather than `vite preview`, deliberately: preview serves dist/,
# which is whatever was last built, so clicking the shortcut after editing the
# source would show an older interface with nothing on screen to say so. This
# always serves what is in src/ and needs no build step first.
#
# Two listeners, because a phone needs something the desktop does not. Over the
# network the page is insecure, and an insecure page is never granted the
# microphone — MINO would open on the phone looking finished and hear nothing.
# bridge/face-tls.mjs serves the same dev server over TLS on its own port, and
# the phone uses that. The desktop window stays on the plain http loopback URL,
# where Chrome already treats the page as secure and no certificate is involved.
param(
  [int]$Port = 5173,
  [int]$TlsPort = 5443
)

$ErrorActionPreference = 'Stop'
$ProjectDir = Split-Path -Parent $PSCommandPath

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { $node = 'C:\Program Files\nodejs\node.exe' }

function Test-Port([int]$Number) {
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    # ConnectAsync with a short wait rather than Test-NetConnection, which
    # probes by ICMP first and takes seconds to admit a port is closed.
    $null = $client.ConnectAsync('127.0.0.1', $Number).Wait(750)
    return $client.Connected
  } catch {
    return $false
  } finally {
    $client.Close()
  }
}

# -- the phone's face --------------------------------------------------------
# Started before the desktop listener so a failure here is loud rather than
# hidden behind a dev server that is already holding the console. It issues its
# own certificate on first use, so there is nothing to prepare here.
if (Test-Port $TlsPort) {
  Write-Host "  the phone's face is already up on $TlsPort"
} else {
  $env:MINO_FACE_TLS_PORT = "$TlsPort"
  $env:MINO_FACE_PORT = "$Port"
  Start-Process -FilePath $node -ArgumentList 'bridge\face-tls.mjs' `
    -WorkingDirectory $ProjectDir -WindowStyle Hidden
  Write-Host "  serving the phone's face over TLS on $TlsPort"
}

Set-Location -LiteralPath $ProjectDir
& $node '.\node_modules\vite\bin\vite.js' --host 0.0.0.0 --port $Port --strictPort
