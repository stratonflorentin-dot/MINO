@echo off
REM One click: MINO's brain, MINO's face, then MINO's window.
REM start-mino.ps1 does the work - this batch file is only here for anyone who
REM double-clicks it instead of the desktop shortcut. It used to hardcode one
REM Chrome path and open the window whether or not anything was listening.
powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0start-mino.ps1"
