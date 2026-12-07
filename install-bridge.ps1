<# 
.SYNOPSIS
    Self-elevating script to install JARVIS Bridge as a scheduled task with writes enabled.
    Run this ONCE in PowerShell (it will prompt for Admin).
#>

# Self-elevate if not already Admin
if (-NOT ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Start-Process powershell.exe "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`"" -Verb RunAs
    exit
}

$TaskName = "JARVIS Bridge"
$ProjectPath = "D:\my projects\jarvis"
$NodePath = "C:\Program Files\nodejs\node.exe"
$BridgeScript = "bridge/server.mjs"

# Delete existing task if present
schtasks /Delete /TN $TaskName /F 2>$null

# Create wrapper batch file with env vars
$WrapperBat = "$ProjectPath\run-bridge-wrapper.bat"
$BatContent = "@echo off`r`nset JARVIS_BRIDGE_PORT=8787`r`nset JARVIS_ALLOW_WRITES=1`r`nset NODE_PATH=C:\Program Files\nodejs`r`ncd /d `"$ProjectPath`"`r`nnode bridge/server.mjs"
Set-Content -Path $WrapperBat -Value $BatContent -Encoding ASCII

# Create the task running as SYSTEM
$Action = New-ScheduledTaskAction -Execute $WrapperBat -WorkingDirectory $ProjectPath
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RunOnlyIfNetworkAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 24)
$Trigger = New-ScheduledTaskTrigger -AtLogOn
$Principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest

Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Principal $Principal -Description "JARVIS Bridge - runs the brain (Claude Agent SDK) for the JARVIS voice assistant" -Force

Write-Host "[OK] JARVIS Bridge task installed (SYSTEM, writes enabled)"
Write-Host ""
Write-Host "Starting it now..."
Start-ScheduledTask -TaskName $TaskName

Start-Sleep 3

# Verify
$listening = netstat -an | Select-String 8787
if ($listening) {
    Write-Host "[OK] Bridge is listening on port 8787"
    try {
        $health = Invoke-RestMethod -Uri "http://localhost:8787/health" -TimeoutSec 5
        Write-Host "[OK] Health check: $($health | ConvertTo-Json -Compress)"
    } catch {
        Write-Host "[WARN] Health endpoint not ready yet (bridge may still be starting)"
    }
} else {
    Write-Host "[WARN] Bridge not listening yet - check Task Scheduler history"
}

Write-Host ""
Write-Host "NEXT: Open Chrome to http://localhost:5173 (run 'npm run dev' in another terminal for the face)"
Write-Host "      Click INITIALISE, allow microphone, say 'Hey Jarvis'"
Read-Host "Press Enter to close"