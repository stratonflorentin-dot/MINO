<# 
.SYNOPSIS
    Creates a Windows Scheduled Task to run JARVIS Bridge at user logon.

.DESCRIPTION
    This script creates a scheduled task that starts the JARVIS bridge (Node.js process)
    automatically when you log into Windows. It runs in the background without a console window.

.NOTES
    Run this script as Administrator for best results (allows "Run whether user is logged on or not").
    To remove the task later: Unregister-ScheduledTask -TaskName "JARVIS Bridge" -Confirm:$false
#>

param(
    [string]$ProjectPath = "D:\my projects\jarvis",
    [string]$NodePath = "C:\Program Files\nodejs\node.exe",
    [string]$BridgeScript = "bridge/server.mjs",
    [int]$Port = 8787,
    [switch]$AllowWrites,
    [switch]$RunAsAdmin
)

$TaskName = "JARVIS Bridge"
$Action = New-ScheduledTaskAction -Execute $NodePath -Argument $BridgeScript -WorkingDirectory $ProjectPath

$Settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -RunOnlyIfNetworkAvailable `
    -ExecutionTimeLimit (New-TimeSpan -Hours 24)

$Trigger = New-ScheduledTaskTrigger -AtLogOn -Delay "00:02:00"

$Principal = if ($RunAsAdmin) {
    New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
} else {
    New-ScheduledTaskPrincipal -UserId (whoami) -LogonType Interactive -RunLevel Highest
}

$EnvVars = @{
    "JARVIS_BRIDGE_PORT" = $Port.ToString()
    "NODE_PATH" = "C:\Program Files\nodejs"
}
if ($AllowWrites) { $EnvVars["JARVIS_ALLOW_WRITES"] = "1" }

# Register the task
try {
    Register-ScheduledTask `
        -TaskName $TaskName `
        -Action $Action `
        -Trigger $Trigger `
        -Settings $Settings `
        -Principal $Principal `
        -Description "JARVIS Bridge - runs the brain (Claude Agent SDK) for the JARVIS voice assistant" `
        -Force `
        -ErrorAction Stop
    
    Write-Host "✓ Scheduled task '$TaskName' created successfully." -ForegroundColor Green
    Write-Host "  The bridge will start automatically at your next login (with a 2-minute delay)." -ForegroundColor Cyan
    Write-Host ""
    Write-Host "To test it now:" -ForegroundColor Yellow
    Write-Host "  Start-ScheduledTask -TaskName '$TaskName'" -ForegroundColor Cyan
    Write-Host ""
    Write-Host "To view logs:" -ForegroundColor Yellow
    Write-Host "  Get-WinEvent -FilterHashtable @{LogName='Application'; ProviderName='TaskScheduler'} | Where-Object {$_.Message -like '*JARVIS*'}" -ForegroundColor Cyan
    Write-Host ""
    Write-Host "To remove later:" -ForegroundColor Yellow
    Write-Host "  Unregister-ScheduledTask -TaskName '$TaskName' -Confirm:`$false" -ForegroundColor Cyan
}
catch {
    $errMsg = $_.ToString()
    Write-Error "Failed to create scheduled task: $errMsg"
    exit 1
}