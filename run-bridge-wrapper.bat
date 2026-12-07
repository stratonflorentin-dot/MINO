@echo off 
set JARVIS_BRIDGE_PORT=8787 
set JARVIS_ALLOW_WRITES=1 
set NODE_PATH=C:\Program Files\nodejs 
cd /d "D:\my projects\jarvis" 
node bridge/server.mjs 
