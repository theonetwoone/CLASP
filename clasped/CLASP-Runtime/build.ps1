$ErrorActionPreference='Stop'
Set-Location -LiteralPath $PSScriptRoot
$vs = & "C:\Program Files (x86)\Microsoft Visual Studio\Installer\vswhere.exe" -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (!$vs) {throw 'MSVC x64 build tools required'}
Import-Module "$vs\Common7\Tools\Microsoft.VisualStudio.DevShell.dll"
Enter-VsDevShell -VsInstallPath $vs -SkipAutomaticLocation -DevCmdArguments '-arch=x64 -host_arch=x64'
& cl.exe /nologo /std:c++20 /utf-8 /EHsc /O2 /MT /W4 /guard:cf native/host.cpp /Fonative/host.obj /Fenative/clasp-host.exe /link /DYNAMICBASE /NXCOMPAT
if ($LASTEXITCODE) {throw "Build failed $LASTEXITCODE"}
