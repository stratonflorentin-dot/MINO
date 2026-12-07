# Issues the certificate MINO's phone face is served under.
#
# A phone will not hand over its microphone to a plain-http page, so the face
# has to be TLS for MINO to hear anything there. A certificate from a real CA is
# not an option — this machine is on a home network with no public name — so it
# is self-signed, and the phone shows a warning once that is tapped through.
#
# Regenerated whenever this machine's addresses change, because a certificate
# issued for yesterday's lease is a certificate for a name that no longer
# resolves to this computer. The addresses are recorded beside the file so the
# check costs nothing on the runs where nothing has changed.
#
# The private key never leaves .mino/, which is gitignored.
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$ProjectDir = Split-Path -Parent (Split-Path -Parent $PSCommandPath)
$Dir = Join-Path $ProjectDir '.mino'
$Pfx = Join-Path $Dir 'face.pfx'
$Stamp = Join-Path $Dir 'face.hosts'

# Known to bridge/face-tls.mjs. Not a secret: it guards a throwaway local key.
$Passphrase = 'mino-local'

$addresses = @(
  Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -notlike '127.*' } |
    Select-Object -ExpandProperty IPAddress |
    Sort-Object -Unique
)

$names = @('localhost') + $addresses
$want = ($names -join ',')

if ((Test-Path -LiteralPath $Pfx) -and (Test-Path -LiteralPath $Stamp)) {
  $have = (Get-Content -LiteralPath $Stamp -Raw).Trim()
  if ($have -eq $want) {
    Write-Host "  face certificate already covers $want"
    exit 0
  }
  Write-Host "  the machine's addresses changed - reissuing the face certificate"
}

if (-not (Test-Path -LiteralPath $Dir)) {
  $null = New-Item -ItemType Directory -Path $Dir -Force
}

Write-Host "  issuing a face certificate for $want"

$cert = New-SelfSignedCertificate -DnsName $names -FriendlyName 'MINO face' -CertStoreLocation 'Cert:\CurrentUser\My' -NotAfter (Get-Date).AddYears(3) -KeyAlgorithm RSA -KeyLength 2048 -KeyExportPolicy Exportable

$secure = ConvertTo-SecureString -String $Passphrase -Force -AsPlainText
Export-PfxCertificate -Cert $cert -FilePath $Pfx -Password $secure | Out-Null
Set-Content -LiteralPath $Stamp -Value $want -Encoding ASCII

Write-Host "  wrote $Pfx"
