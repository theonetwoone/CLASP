@echo off
setlocal
cd /d "%~dp0" || exit /b 1
where py.exe >nul 2>nul
if errorlevel 1 (
  python.exe -I -B setup_runtime.py
) else (
  py.exe -3.12 -I -B setup_runtime.py
)
if errorlevel 1 echo Setup did not complete. Check the message above. Python 3.12 x64 is required.
pause
