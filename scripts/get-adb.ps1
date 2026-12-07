# Puts adb where MINO can find it.
#
# Everything MINO does on the phone — opening a link, reading a notification,
# starting a call, mirroring the screen — is an adb command, and adb is not part
# of Windows. It lives in Google's platform-tools, which is a plain zip with no
# installer, so this fetches it once into .mino/ and the bridge looks there
# before it looks at PATH. That keeps the checkout self-contained: nothing is
# added to the system, and removing .mino/ removes all of it.
#
# 7 MB, from Google's own CDN. Nothing else is downloaded.
[CmdletBinding()]
param([switch]$Force)

$ErrorActionPreference = 'Stop'
$ProjectDir = Split-Path -Parent (Split-Path -Parent $PSCommandPath)
$Dir = Join-Path $ProjectDir '.mino'
$Tools = Join-Path $Dir 'platform-tools'
$Adb = Join-Path $Tools 'adb.exe'

if ((Test-Path -LiteralPath $Adb) -and -not $Force) {
  Write-Host "  adb is already in .mino - $Adb"
  exit 0
}

if (-not (Test-Path -LiteralPath $Dir)) {
  $null = New-Item -ItemType Directory -Path $Dir -Force
}

$url = 'https://dl.google.com/android/repository/platform-tools-latest-windows.zip'
$zip = Join-Path $Dir 'platform-tools.zip'

Write-Host '  downloading Android platform-tools (7 MB)'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing

Write-Host '  unpacking'
if (Test-Path -LiteralPath $Tools) { Remove-Item -LiteralPath $Tools -Recurse -Force }
Expand-Archive -LiteralPath $zip -DestinationPath $Dir -Force
Remove-Item -LiteralPath $zip -Force

if (-not (Test-Path -LiteralPath $Adb)) {
  throw "The archive did not contain adb.exe where it was expected ($Adb)."
}

Write-Host "  adb is ready - $Adb"
