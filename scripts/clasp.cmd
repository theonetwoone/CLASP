@echo off
setlocal EnableExtensions EnableDelayedExpansion
REM clasp — open CLASP with a folder as the project working dir.
REM Usage: clasp [folder] | clasp --project folder
REM Never set CLASP_HOME here (that is ~/.clasp state). Prefer repo launch.

set "LOG=%TEMP%\clasp-cli.log"
echo clasp %DATE% %TIME% args=%*>> "%LOG%"

set "TARGET="
if /I "%~1"=="--project" goto arg_project
if /I "%~1"=="-h" goto usage
if /I "%~1"=="--help" goto usage
if not "%~1"=="" goto arg_folder
set "TARGET=%CD%"
goto resolve_target

:arg_project
if "%~2"=="" (
  echo clasp: missing folder after --project 1>&2
  echo FAIL missing --project path>> "%LOG%"
  exit /b 1
)
set "TARGET=%~2"
goto resolve_target

:arg_folder
set "TARGET=%~1"
goto resolve_target

:usage
echo Usage: clasp [folder]
echo        clasp --project folder
echo Opens CLASP with that folder as the project working directory.
exit /b 0

:resolve_target
REM Expand to absolute path without IF blocks that choke on parentheses.
for %%I in ("!TARGET!") do set "TARGET=%%~fI"
if "!TARGET!"=="" (
  echo clasp: empty folder path 1>&2
  echo FAIL empty target>> "%LOG%"
  exit /b 1
)
REM Trailing \ before " breaks cmd quoting — test with \. instead.
if exist "!TARGET!\." goto target_ok
echo clasp: folder not found: !TARGET! 1>&2
echo FAIL folder not found: !TARGET!>> "%LOG%"
exit /b 1

:target_ok
set "HOME_FILE=%LOCALAPPDATA%\CLASP\clasp-home.txt"
set "EXE="
set "MODE=repo"
set "INSTALL_ROOT="

if exist "%HOME_FILE%" set /p INSTALL_ROOT=<"%HOME_FILE%"

REM Preferred: the installed app's normal CLASP.exe launcher.
if exist "%LOCALAPPDATA%\Programs\CLASP\CLASP.exe" (
  set "EXE=%LOCALAPPDATA%\Programs\CLASP\CLASP.exe"
  set "MODE=launcher"
  goto have_exe
)

REM Fallback: the installed app's wscript entrypoint.
if exist "%LOCALAPPDATA%\Programs\CLASP\launch-clasp.vbs" (
  set "EXE=%LOCALAPPDATA%\Programs\CLASP\launch-clasp.vbs"
  set "MODE=installed"
  goto have_exe
)

REM Prefer repo launch when checkout has launch-clasp.cmd
if not defined INSTALL_ROOT goto find_packaged
if exist "!INSTALL_ROOT!\scripts\launch-clasp.cmd" (
  set "EXE=!INSTALL_ROOT!\scripts\launch-clasp.cmd"
  set "MODE=repo"
  goto have_exe
)

:find_packaged
if not defined INSTALL_ROOT goto find_common
if exist "!INSTALL_ROOT!\CLASP.exe" (
  set "EXE=!INSTALL_ROOT!\CLASP.exe"
  set "MODE=packaged"
  goto have_exe
)
if exist "!INSTALL_ROOT!\win-unpacked\CLASP.exe" (
  set "EXE=!INSTALL_ROOT!\win-unpacked\CLASP.exe"
  set "MODE=packaged"
  goto have_exe
)
if exist "!INSTALL_ROOT!\dist\win-unpacked\CLASP.exe" (
  set "EXE=!INSTALL_ROOT!\dist\win-unpacked\CLASP.exe"
  set "MODE=packaged"
  goto have_exe
)
if exist "!INSTALL_ROOT!\release\win-unpacked\CLASP.exe" (
  set "EXE=!INSTALL_ROOT!\release\win-unpacked\CLASP.exe"
  set "MODE=packaged"
  goto have_exe
)

:find_common
if exist "%LOCALAPPDATA%\Programs\CLASP\CLASP.exe" (
  set "EXE=%LOCALAPPDATA%\Programs\CLASP\CLASP.exe"
  set "MODE=packaged"
  goto have_exe
)
if exist "%ProgramFiles%\CLASP\CLASP.exe" (
  set "EXE=%ProgramFiles%\CLASP\CLASP.exe"
  set "MODE=packaged"
  goto have_exe
)

set "HERE=%~dp0"
if exist "!HERE!launch-clasp.cmd" (
  set "EXE=!HERE!launch-clasp.cmd"
  set "MODE=repo"
  goto have_exe
)

echo clasp: CLASP not found. Run npm run dist or scripts\install-shell.ps1 first. 1>&2
echo FAIL no exe>> "%LOG%"
exit /b 1

:have_exe
REM Never pass install-root as CLASP_HOME.
set "CLASP_HOME="
echo target=!TARGET! mode=!MODE! exe=!EXE!>> "%LOG%"

if /I "!MODE!"=="launcher" (
  start "" "!EXE!" --project "!TARGET!"
  exit /b 0
)

if /I "!MODE!"=="packaged" (
  start "" "!EXE!" --project "!TARGET!"
  exit /b 0
)

if /I "!MODE!"=="installed" (
  start "" wscript.exe "!EXE!" "!TARGET!"
  exit /b 0
)

call "!EXE!" --project "!TARGET!"
echo launch exit=!ERRORLEVEL!>> "%LOG%"
exit /b !ERRORLEVEL!
