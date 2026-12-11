@echo off
setlocal EnableExtensions EnableDelayedExpansion
cd /d "%~dp0.."
set "LOG=%TEMP%\clasp-launch.log"
echo CLASP launch %DATE% %TIME%> "%LOG%"
echo root=%CD%>> "%LOG%"

REM Clear mistaken CLASP_HOME=repo from older clasp.cmd wrappers.
if /I "%CLASP_HOME%"=="%CD%" set "CLASP_HOME="

set "PACKAGED=%CD%\release\win-unpacked\CLASP.exe"
set "ELECTRON=%CD%\node_modules\electron\dist\electron.exe"
set "MAIN=%CD%\dist\main\index.js"
set "BUDGET=%CD%\scripts\process-budget.js"
set "TSC=%CD%\node_modules\.bin\tsc.cmd"

set "PROJECT="
if /I "%~1"=="--project" goto have_project_flag
if "%~1"=="" goto after_project
if exist "%~1\" set "PROJECT=%~f1"
goto after_project

:have_project_flag
if not "%~2"=="" set "PROJECT=%~f2"

:after_project
if defined PROJECT echo project=!PROJECT!>> "%LOG%"

REM Syntax/CI check without opening a window: set CLASP_LAUNCH_DRYRUN=1.
if "%CLASP_LAUNCH_DRYRUN%"=="1" (
  echo dry-run: paths resolved, not launching>> "%LOG%"
  if exist "!PACKAGED!" (echo dry-run target=packaged !PACKAGED!>> "%LOG%") else (echo dry-run target=dev>> "%LOG%")
  exit /b 0
)

REM A stale Chromium single-instance lock file makes the app exit 0 with no
REM window ("nothing opens"). Only clear it when no CLASP/Electron is running.
tasklist /FI "IMAGENAME eq electron.exe" 2>nul | find /I "electron.exe" >nul
if errorlevel 1 (
  del /f /q "%APPDATA%\clasp\SingletonLock" >nul 2>&1
  del /f /q "%APPDATA%\clasp\lockfile" >nul 2>&1
  echo lock-cleanup done>> "%LOG%"
) else (
  echo other electron running - lock kept>> "%LOG%"
)

REM Prefer the packaged, self-contained app when it exists: it does not depend on
REM node_modules and behaves like a normal desktop application.
if not exist "!PACKAGED!" goto dev_launch
echo packaged launch: !PACKAGED!>> "%LOG%"
if defined PROJECT (
  start "CLASP" /D "%CD%\release\win-unpacked" "!PACKAGED!" --project "!PROJECT!"
) else (
  start "CLASP" /D "%CD%\release\win-unpacked" "!PACKAGED!"
)
if errorlevel 1 echo packaged start failed>> "%LOG%"
echo started packaged>> "%LOG%"
exit /b 0

:dev_launch
if exist "!MAIN!" goto have_main
echo dist missing - building>> "%LOG%"
if exist "!TSC!" goto do_build
echo tsc missing - run npm install / npm run build>> "%LOG%"
exit /b 1

:do_build
call "!TSC!" -p tsconfig.json >> "%LOG%" 2>&1
if exist "!MAIN!" goto have_main
echo build failed - no main>> "%LOG%"
exit /b 1

:have_main
if exist "!ELECTRON!" goto have_electron
echo electron binary missing>> "%LOG%"
exit /b 1

:have_electron
set "HEAP=3072"
set "JSFLAGS=--max-old-space-size=3072"
if not exist "!BUDGET!" goto after_budget
for /f "usebackq delims=" %%A in (`node -e "const b=require('./scripts/process-budget'); b.applyLaunchEnv(); process.stdout.write(String(b.softMaxOldSpaceMb()))"`) do set "HEAP=%%A"
set "JSFLAGS=--max-old-space-size=!HEAP!"
if defined UV_THREADPOOL_SIZE goto after_budget
for /f "usebackq delims=" %%A in (`node -e "const b=require('./scripts/process-budget'); process.stdout.write(String(b.softUvThreadpoolSize()))"`) do set "UV_THREADPOOL_SIZE=%%A"

:after_budget
echo soft heap Mb=!HEAP!>> "%LOG%"
if not defined PROJECT goto start_plain
start "CLASP" /D "%CD%" "!ELECTRON!" . --js-flags="!JSFLAGS!" --disable-renderer-backgrounding --disable-background-timer-throttling --project "!PROJECT!"
echo started project>> "%LOG%"
exit /b 0

:start_plain
start "CLASP" /D "%CD%" "!ELECTRON!" . --js-flags="!JSFLAGS!" --disable-renderer-backgrounding --disable-background-timer-throttling
echo started>> "%LOG%"
exit /b 0
