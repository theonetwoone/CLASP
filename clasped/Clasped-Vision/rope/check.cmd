@echo off
setlocal
cd /d "%~dp0" || exit /b 1
set "TEMP=%CD%"
set "TMP=%CD%"
call "..\..\CLASP-Runtime\engines\qwengine\.toolchain\env.bat" || exit /b 1
cl.exe /nologo /std:c++20 /EHsc /O2 /W4 /Fe:grid_test.exe grid_test.cpp || exit /b 1
grid_test.exe || exit /b 1
