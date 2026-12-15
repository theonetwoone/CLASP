# Windows x64, MSVC 2022 and Ada sm_89. Run in a new PowerShell process.
[CmdletBinding()]
param(
    [string]$Python = 'python',
    [string]$QwSource,
    [string]$Wheelhouse,
    [ValidateRange(1,32)][int]$Jobs = 4
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
function Invoke-ClaspedBuildCommand {
    param([string]$Program, [string[]]$Arguments = @())
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Program exited with code $LASTEXITCODE" }
}

if (-not [Environment]::Is64BitProcess -or $env:OS -ne 'Windows_NT') {
    throw 'Use 64-bit PowerShell on Windows.'
}
$base = Split-Path -Parent $PSScriptRoot
$runtime = Join-Path $base 'CLASP-Runtime'
$vision = Join-Path $base 'Clasped-Vision'
$q = Join-Path $runtime 'engines\qwengine'
$tc = Join-Path $q '.toolchain'
$tools = Join-Path $tc 'Scripts'
$cuda = Join-Path $tc 'Lib\site-packages\nvidia\cu13'
$prepare = Join-Path $PSScriptRoot 'prepare.py'
$pythonExe = (Get-Command $Python -CommandType Application | Select-Object -First 1).Source
$env:PYTHONUTF8 = '1'
Invoke-ClaspedBuildCommand $pythonExe @('-B','-c','import sys; sys.exit(int(sys.version_info < (3,11) or sys.maxsize < 2**32))')
$vswhere = Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Microsoft Visual Studio\Installer\vswhere.exe'
$vs = & $vswhere -version '[17.0,18.0)' -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (!$vs) { throw 'Visual Studio 2022 x64 C++ Build Tools and a Windows SDK are required.' }
$sourceArgs = @('-B',$prepare,'source')
if ($QwSource) { $sourceArgs += @('--source',(Resolve-Path -LiteralPath $QwSource).Path) }
$installArgs = @('-m','pip','--disable-pip-version-check','install','--only-binary=:all:','--require-hashes','-r',(Join-Path $PSScriptRoot 'toolchain.txt'))
if ($Wheelhouse) { $installArgs += @('--no-index','--find-links',(Resolve-Path -LiteralPath $Wheelhouse).Path) }
Invoke-ClaspedBuildCommand $pythonExe $sourceArgs

$privatePython = Join-Path $tools 'python.exe'
if (!(Test-Path -LiteralPath $privatePython)) { Invoke-ClaspedBuildCommand $pythonExe @('-m','venv',$tc) }
Invoke-ClaspedBuildCommand $privatePython $installArgs
Invoke-ClaspedBuildCommand $privatePython @('-m','pip','check')
Import-Module (Join-Path $vs 'Common7\Tools\Microsoft.VisualStudio.DevShell.dll')
Enter-VsDevShell -VsInstallPath $vs -SkipAutomaticLocation -DevCmdArguments '-arch=x64 -host_arch=x64'
$env:CUDA_PATH = $cuda
$env:CUDAToolkit_ROOT = $cuda
$env:PATH = "$tools;$cuda\bin;$cuda\bin\x86_64;$cuda\nvvm\bin;$env:PATH"
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'env.bat') -Destination (Join-Path $tc 'env.bat') -Force

# The Windows cuBLAS wheels provide the DLL exports, but omit MSVC import libraries.
foreach ($name in 'cublas', 'cublasLt') {
    $dll = $name + '64_13.dll'
    $library = Join-Path $cuda "lib\x64\$name.lib"
    $definition = Join-Path $cuda "lib\x64\$name.def"
    $symbols = @(& dumpbin.exe /nologo /exports (Join-Path $cuda "bin\x86_64\$dll") |
        ForEach-Object { if ($_ -match '^\s+\d+\s+[0-9A-Fa-f]+\s+[0-9A-Fa-f]{8}\s+(\S+)') { $matches[1] } })
    if ($LASTEXITCODE -ne 0 -or $symbols.Count -eq 0) { throw "No exports found for $dll" }
    Set-Content -LiteralPath $definition -Encoding ascii -Value (@("LIBRARY $dll",'EXPORTS') + $symbols)
    Invoke-ClaspedBuildCommand 'lib.exe' @('/nologo','/machine:x64',"/def:$definition","/out:$library")
}

# Run from the engine directory for short, relative source paths in Ninja.
Push-Location -LiteralPath $q
try {
    $cmake = Join-Path $tools 'cmake.exe'
    $cudaPath = $cuda.Replace('\','/')
    $sourcePath = $q.Replace('\','/')
    Invoke-ClaspedBuildCommand $cmake @('-S','.','-B','build','-G','Ninja','-DCMAKE_BUILD_TYPE=Release',
        "-DCMAKE_CUDA_COMPILER=$cudaPath/bin/nvcc.exe",'-DCMAKE_CUDA_ARCHITECTURES=89',
        "-DCUDAToolkit_ROOT=$cudaPath","-DCMAKE_PROJECT_qwengine_INCLUDE=$sourcePath/clasp-native/overlay.cmake")
    Invoke-ClaspedBuildCommand $cmake @('--build','build','--target','clasp-qwengine','qwengine-serve','qwengine-bench','-j',"$Jobs")
    foreach ($dll in 'cublas64_13.dll','cublasLt64_13.dll','cudart64_13.dll') {
        Copy-Item -LiteralPath (Join-Path $cuda "bin\x86_64\$dll") -Destination (Join-Path $q 'build\apps') -Force
    }
} finally { Pop-Location }

Push-Location -LiteralPath $runtime
try {
    Invoke-ClaspedBuildCommand 'cl.exe' @('/nologo','/std:c++20','/utf-8','/EHsc','/O2','/MT','/W4','/guard:cf',
        'native/host.cpp','/Fonative/host.obj','/Fenative/clasp-host.exe','/link','/DYNAMICBASE','/NXCOMPAT')
} finally { Pop-Location }

Invoke-ClaspedBuildCommand $pythonExe @('-B',$prepare,'inputs')
Invoke-ClaspedBuildCommand (Join-Path $vision 'rope\build.cmd')
Invoke-ClaspedBuildCommand $pythonExe @('-B',(Join-Path $vision 'build.py'),'--elastic')
Invoke-ClaspedBuildCommand $pythonExe @('-B',$prepare,'install')
Write-Host 'Clasped text and vision workers are ready. No models were downloaded or started.'
