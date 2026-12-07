<#
.SYNOPSIS
    Points Desktop\MINO.lnk (and a Start menu entry) at the MINO desktop app.

.DESCRIPTION
    The old shortcut ran start-mino.ps1, which opened MINO in a Chrome window.
    This one opens the Electron app in desktop/, which starts the brain itself,
    keeps listening from the tray, and has global hotkeys. start-mino.ps1 is
    left in place if you ever want the browser version back.

    Run with: powershell -ExecutionPolicy Bypass -File scripts\install-desktop.ps1
#>

$ErrorActionPreference = 'Stop'
$ProjectDir = Split-Path -Parent (Split-Path -Parent $PSCommandPath)
$Electron = Join-Path $ProjectDir 'node_modules\electron\dist\electron.exe'
$Main = Join-Path $ProjectDir 'desktop\main.cjs'
$Icon = Join-Path $ProjectDir 'desktop\icon.ico'

if (-not (Test-Path -LiteralPath $Electron)) {
  throw "Electron is not installed. Run 'npm install' in $ProjectDir first."
}
if (-not (Test-Path -LiteralPath $Icon)) {
  & 'C:\Program Files\nodejs\node.exe' (Join-Path $ProjectDir 'scripts\make-desktop-icon.mjs')
}

$shell = New-Object -ComObject WScript.Shell
$targets = @(
  (Join-Path ([Environment]::GetFolderPath('Desktop')) 'MINO.lnk'),
  (Join-Path ([Environment]::GetFolderPath('Programs')) 'MINO.lnk')
)
foreach ($lnkPath in $targets) {
  $lnk = $shell.CreateShortcut($lnkPath)
  $lnk.TargetPath = $Electron
  $lnk.Arguments = "`"$Main`""
  $lnk.WorkingDirectory = $ProjectDir
  $lnk.IconLocation = "$Icon,0"
  $lnk.Description = 'MINO - local desktop assistant'
  $lnk.Save()
  Write-Host "  wrote $lnkPath"
}
Write-Host 'Done. Open MINO from the desktop or the Start menu.'
