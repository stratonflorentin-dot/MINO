@echo off
REM JARVIS Bridge Auto-Start Script
REM Place a shortcut to this file in shell:startup to run on login

set "NODE_PATH=C:\Program Files\nodejs"
set "PATH=%NODE_PATH%;%PATH%"
set "JARVIS_BRIDGE_PORT=8787"

cd /d "D:\my projects\jarvis"

echo Starting JARVIS Bridge on port %JARVIS_BRIDGE_PORT%...
node bridge/server.mjs