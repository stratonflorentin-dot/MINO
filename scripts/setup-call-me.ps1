# Store the Bland API key encrypted for this Windows account and the user's
# callback number in .mino/. DPAPI protects the key; neither value is printed.
$ErrorActionPreference = 'Stop'
$ProjectDir = Split-Path -Parent $PSScriptRoot
$Dir = Join-Path $ProjectDir '.mino'
$KeyFile = Join-Path $Dir 'call-me-key.dpapi'
$ConfigFile = Join-Path $Dir 'call-me.json'

if (-not (Test-Path -LiteralPath $Dir)) {
  $null = New-Item -ItemType Directory -Path $Dir -Force
}

$secureKey = Read-Host 'Paste your Bland API key (input is hidden)' -AsSecureString
if ($secureKey.Length -lt 8) { throw 'That key looks too short; no settings were saved.' }
$phone = (Read-Host 'Your phone number in international format, e.g. +2547…').Trim()
if ($phone -notmatch '^\+[1-9]\d{7,14}$') { throw 'Use E.164 format, for example +254712345678.' }

$encrypted = ConvertFrom-SecureString -SecureString $secureKey
Set-Content -LiteralPath $KeyFile -Value $encrypted -Encoding ASCII
Set-Content -LiteralPath $ConfigFile -Value (@{ phone = $phone } | ConvertTo-Json) -Encoding UTF8
Write-Host 'Call-me details saved privately under .mino for this Windows account.'
