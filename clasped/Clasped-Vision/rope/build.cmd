@echo off
setlocal
cd /d "%~dp0" || exit /b 1
set "TEMP=%CD%"
set "TMP=%CD%"
for %%I in ("%~dp0..\..\CLASP-Runtime\engines\qwengine") do set "QE=%%~fI"
call "%QE%\.toolchain\env.bat" || exit /b 1
if "%~1"=="" (
  for %%S in (qk_norm_rope kv_append indexer) do (
    call :compile %%S || exit /b 1
  )
  exit /b 0
)
:compile
set "SRC=%~1"
"%CUDA_PATH%\bin\nvcc.exe" -forward-unknown-to-host-compiler -DNOMINMAX -DQWENGINE_ENABLE_FP8_MMA=1 -DQWENGINE_ENABLE_SM90_FEATURES=0 -DQWENGINE_HAS_PRE_SM90=1 -DSPDLOG_COMPILED_LIB -DWIN32_LEAN_AND_MEAN -D_CRT_SECURE_NO_WARNINGS -D_USE_MATH_DEFINES ^
  -I"%QE%\include" -I"%QE%\src" -isystem "%QE%\third_party" -isystem "%CUDA_PATH%\include" -isystem "%CUDA_PATH%\include\cccl" -isystem "%QE%\third_party\spdlog\include" ^
  -D_WINDOWS -Xcompiler=" /EHsc" -Xcompiler="-O2 -Ob2" -DNDEBUG -std=c++20 "--generate-code=arch=compute_89,code=[compute_89,sm_89]" -Xcompiler=-MD -Xcompiler=/Zc:preprocessor,/Zc:__cplusplus,/utf-8,/EHsc,/bigobj -lineinfo --expt-relaxed-constexpr -x cu -c "%SRC%.cu" -o "%SRC%.cu.obj" -Xcompiler=-Fd%SRC%.pdb,-FS
exit /b %errorlevel%
