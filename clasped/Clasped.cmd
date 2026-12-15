@echo off
setlocal
cd /d "%~dp0CLASP-Runtime" || exit /b 1
if not exist ".configured" (
  echo Run Setup.cmd first.
  pause
  exit /b 1
)
".venv\Scripts\python.exe" -B Clasped.pyw
if errorlevel 1 pause
