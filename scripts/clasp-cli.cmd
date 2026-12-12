@echo off
setlocal EnableExtensions
REM clasp - open CLASP with a folder as the project working directory.
REM The CLASP installer copies this file to %LOCALAPPDATA%\CLASP\bin\clasp.cmd
REM and puts that directory on the user PATH.
REM The install location is read from HKCU\Software\CLASP\InstallLocation so the
REM shim keeps working if the installer folder is moved and the key is updated.

set "CLASP_EXE="
for /f "tokens=2,*" %%A in ('reg query "HKCU\Software\CLASP" /v InstallLocation 2^>nul ^| findstr /i "InstallLocation"') do set "CLASP_EXE=%%B"
if not defined CLASP_EXE set "CLASP_EXE=%LOCALAPPDATA%\Programs\CLASP\CLASP.exe"

if /I "%~1"=="-h" goto usage
if /I "%~1"=="--help" goto usage

set "TARGET="
if /I "%~1"=="--project" goto arg_project
if not "%~1"=="" set "TARGET=%~1"
if not defined TARGET set "TARGET=%CD%"
goto resolve_target

:arg_project
if "%~2"=="" (
  echo clasp: missing folder after --project 1>&2
  exit /b 1
)
set "TARGET=%~2"

:resolve_target
for %%I in ("%TARGET%") do set "TARGET=%%~fI"
if not exist "%TARGET%\." (
  echo clasp: folder not found: %TARGET% 1>&2
  exit /b 1
)
if not exist "%CLASP_EXE%" (
  echo clasp: CLASP.exe not found at %CLASP_EXE% - reinstall CLASP 1>&2
  exit /b 1
)
start "" "%CLASP_EXE%" --project "%TARGET%"
exit /b 0

:usage
echo Usage: clasp [folder]
echo        clasp --project folder
echo Opens CLASP with that folder as the project working directory.
exit /b 0
