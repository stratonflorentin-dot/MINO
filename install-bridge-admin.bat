@echo off
REM Self-elevating batch to create JARVIS Bridge scheduled task with writes enabled
REM Run this file - it will prompt for Admin

net session >nul 2>&1
if %errorLevel% neq 0 (
    echo Requesting Administrator privileges...
    powershell -Command "Start-Process '%~f0' -Verb RunAs"
    exit /b
)

echo [Admin confirmed] Creating JARVIS Bridge scheduled task...

schtasks /Delete /TN "JARVIS Bridge" /F 2>nul

REM Create wrapper batch with env vars
echo @echo off > "D:\my projects\jarvis\run-bridge-wrapper.bat"
echo set JARVIS_BRIDGE_PORT=8787 >> "D:\my projects\jarvis\run-bridge-wrapper.bat"
echo set JARVIS_ALLOW_WRITES=1 >> "D:\my projects\jarvis\run-bridge-wrapper.bat"
echo set NODE_PATH=C:\Program Files\nodejs >> "D:\my projects\jarvis\run-bridge-wrapper.bat"
echo cd /d "D:\my projects\jarvis" >> "D:\my projects\jarvis\run-bridge-wrapper.bat"
echo node bridge/server.mjs >> "D:\my projects\jarvis\run-bridge-wrapper.bat"

schtasks /Create /TN "JARVIS Bridge" /TR "D:\my projects\jarvis\run-bridge-wrapper.bat" /SC ONLOGON /RL HIGHEST /F /V1

if %ERRORLEVEL% EQU 0 (
    echo [OK] Task created successfully
    echo Starting task now...
    schtasks /Run /TN "JARVIS Bridge"
    
    timeout /t 5 /nobreak >nul
    
    netstat -an | findstr 8787 >nul
    if %ERRORLEVEL% EQU 0 (
        echo [OK] Bridge is listening on port 8787
        curl -s http://localhost:8787/health 2>nul && echo.
    ) else (
        echo [WARN] Bridge not listening yet - check Task Scheduler
    )
) else (
    echo [FAIL] Could not create task
)

echo.
echo NEXT: Open Chrome to http://localhost:5173
echo       Run 'npm run dev' in another terminal for the face
echo       Click INITIALISE, allow microphone, say 'Hey Jarvis'
pause