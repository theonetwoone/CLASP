@echo off
rem Installed locally in qwengine\.toolchain for Clasped-Vision\rope\build.cmd.
rem MSVC is already initialized by build.ps1.
if not defined VSCMD_VER exit /b 1
set "CUDA_PATH=%~dp0Lib\site-packages\nvidia\cu13"
set "CUDAToolkit_ROOT=%CUDA_PATH%"
set "PATH=%~dp0Scripts;%CUDA_PATH%\bin;%CUDA_PATH%\bin\x86_64;%CUDA_PATH%\nvvm\bin;%PATH%"
exit /b 0
