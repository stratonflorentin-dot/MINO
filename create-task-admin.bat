@echo off
REM Creates a scheduled task to run JARVIS Bridge at logon
REM Run this as Administrator

schtasks /Create /TN "JARVIS Bridge" /TR "C:\Program Files\nodejs\node.exe bridge/server.mjs" /SC ONLOGON /DELAY 0002:00 /RL HIGHEST /F /V1

if %ERRORLEVEL% EQU 0 (
    echo Task created successfully!
    echo The bridge will start automatically at your next login (with a 2-minute delay).
) else (
    echo Failed to create task. Run this as Administrator.
)
pause