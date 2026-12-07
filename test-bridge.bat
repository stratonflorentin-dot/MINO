@echo off
REM Quick test: start the bridge in this window to verify it works
set "NODE_PATH=C:\Program Files\nodejs"
set "PATH=%NODE_PATH%;%PATH%"
set "JARVIS_BRIDGE_PORT=8787"

cd /d "D:\my projects\jarvis"

echo Testing JARVIS Bridge...
echo Press Ctrl+C to stop
echo.

node bridge/server.mjs