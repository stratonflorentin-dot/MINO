# Starts MINO's local bridge at sign-in with the project-private settings.
# Secrets remain in .env.local; this script never prints them.
$ProjectDir = Split-Path -Parent $PSCommandPath
$EnvFile = Join-Path $ProjectDir '.env.local'

if (Test-Path -LiteralPath $EnvFile) {
  Get-Content -LiteralPath $EnvFile | ForEach-Object {
    if ($_ -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$') {
      $value = $Matches[2].Trim()
      if (($value.StartsWith('"') -and $value.EndsWith('"')) -or
          ($value.StartsWith("'") -and $value.EndsWith("'"))) {
        $value = $value.Substring(1, $value.Length - 2)
      }
      [Environment]::SetEnvironmentVariable($Matches[1], $value, 'Process')
    }
  }
}

$env:JARVIS_ALLOW_WRITES = '1'
$env:JARVIS_ALLOWED_ORIGINS = 'https://tony-jarvis-sigma.vercel.app'
# The phone's face is served over TLS from this machine's LAN address, so its
# origin is neither http nor localhost and the rule above refuses it. LAN mode
# admits the private ranges as a whole rather than one leased address, which
# changes whenever the router feels like it.
$env:JARVIS_ALLOW_LAN = '1'
Set-Location -LiteralPath $ProjectDir
& 'C:\Program Files\nodejs\node.exe' 'bridge/server.mjs'
