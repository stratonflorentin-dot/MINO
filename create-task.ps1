$TaskName = 'JARVIS Bridge'
$ProjectPath = 'D:\my projects\jarvis'
$NodePath = 'C:\Program Files\nodejs\node.exe'
$BridgeScript = 'bridge/server.mjs'
$Port = 8787

$Action = New-ScheduledTaskAction -Execute $NodePath -Argument $BridgeScript -WorkingDirectory $ProjectPath
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RunOnlyIfNetworkAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 24)
$Trigger = New-ScheduledTaskTrigger -AtLogOn
$Principal = New-ScheduledTaskPrincipal -UserId (whoami) -LogonType Interactive -RunLevel Highest

Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Principal $Principal -Description 'JARVIS Bridge - runs the brain (Claude Agent SDK) for the JARVIS voice assistant' -Force
Write-Host 'Task created successfully'