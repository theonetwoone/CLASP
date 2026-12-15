$ErrorActionPreference='Stop'
$vs = & (Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Microsoft Visual Studio\Installer\vswhere.exe') -version '[17.0,18.0)' -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (!$vs) {throw 'VS 2022 x64 build tools required'}
Import-Module "$vs\Common7\Tools\Microsoft.VisualStudio.DevShell.dll"
Enter-VsDevShell -VsInstallPath $vs -SkipAutomaticLocation -DevCmdArguments '-arch=x64 -host_arch=x64'
New-Item -ItemType Directory -Force -Path "$PSScriptRoot/local"|Out-Null
$env:TMP=$env:TEMP="$PSScriptRoot/local"
python -B "$PSScriptRoot/build.py" @args
if ($LASTEXITCODE) {throw "Build failed $LASTEXITCODE"}
