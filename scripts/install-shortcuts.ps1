# Install CLASP Desktop + Start Menu shortcuts (no terminal to launch).
# Usage: powershell -ExecutionPolicy Bypass -File scripts/install-shortcuts.ps1

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path (Join-Path $Root "scripts\launch-clasp.vbs"))) {
  $Root = Split-Path -Parent $MyInvocation.MyCommand.Path
  $Root = Split-Path -Parent $Root
}

$Vbs = Join-Path $Root "scripts\launch-clasp.vbs"
$Ico = Join-Path $Root "assets\icon.ico"
$Png = Join-Path $Root "assets\icon-512.png"
if (-not (Test-Path $Png)) { $Png = Join-Path $Root "assets\icon.png" }

function Write-IcoFromPng([string]$pngPath, [string]$icoPath) {
  $png = [System.IO.File]::ReadAllBytes($pngPath)
  $ms = New-Object System.IO.MemoryStream
  $bw = New-Object System.IO.BinaryWriter $ms
  $bw.Write([uint16]0)
  $bw.Write([uint16]1)
  $bw.Write([uint16]1)
  $bw.Write([byte]0)
  $bw.Write([byte]0)
  $bw.Write([byte]0)
  $bw.Write([byte]0)
  $bw.Write([uint16]1)
  $bw.Write([uint16]32)
  $bw.Write([uint32]$png.Length)
  $bw.Write([uint32]22)
  $bw.Write($png)
  $bw.Flush()
  [System.IO.File]::WriteAllBytes($icoPath, $ms.ToArray())
  $bw.Close(); $ms.Close()
}

if (-not (Test-Path $Ico) -or ((Test-Path $Png) -and (Get-Item $Png).LastWriteTime -gt (Get-Item $Ico).LastWriteTime)) {
  if (Test-Path $Png) {
    Write-IcoFromPng -pngPath $Png -icoPath $Ico
  }
}

$PackagedExe = Join-Path $Root "release\win-unpacked\CLASP.exe"

# The installed app under %LOCALAPPDATA%\Programs\CLASP is the path that has
# proven to launch on this machine (simple wscript -> electron "." launcher),
# and `npm run sync:installed` keeps it equal to this checkout. Prefer it; fall
# back to the repo launcher only when no installed runtime exists.
$InstalledRoot = Join-Path $env:LOCALAPPDATA "Programs\CLASP"
$InstalledVbs = Join-Path $InstalledRoot "launch-clasp.vbs"
$InstalledElectron = Join-Path $InstalledRoot "node_modules\electron\dist\electron.exe"
$InstalledIco = Join-Path $InstalledRoot "assets\icon.ico"
$InstalledExe = Join-Path $InstalledRoot "CLASP.exe"
$UseInstalled = (Test-Path $InstalledExe) -and (Test-Path (Join-Path $InstalledRoot "dist\main\index.js"))
$RepoElectron = Join-Path $Root "node_modules\electron\dist\electron.exe"
$RepoMain = Join-Path $Root "dist\main\index.js"

function New-ClaspShortcut([string]$lnkPath) {
  $w = New-Object -ComObject WScript.Shell
  $sc = $w.CreateShortcut($lnkPath)
  if ($UseInstalled) {
    # Normal Windows app shortcut: CLASP.exe is a tiny native launcher that
    # starts the Electron runtime from its own directory.
    $sc.TargetPath = $InstalledExe
    $sc.Arguments = ""
    $sc.WorkingDirectory = $InstalledRoot
    $sc.Description = "CLASP - model-driven coding workbench"
    if (Test-Path $InstalledIco) { $sc.IconLocation = "$InstalledIco,0" }
  } elseif ((Test-Path $RepoElectron) -and (Test-Path $RepoMain)) {
    $sc.TargetPath = $RepoElectron
    $sc.Arguments = "."
    $sc.WorkingDirectory = $Root
    $sc.Description = "CLASP - model-driven coding workbench"
    if (Test-Path $Ico) { $sc.IconLocation = "$Ico,0" }
  } else {
    $sc.TargetPath = Join-Path $env:WINDIR "System32\wscript.exe"
    $sc.Arguments = "`"$Vbs`""
    $sc.WorkingDirectory = $Root
    $sc.Description = "CLASP - model-driven coding workbench"
    if (Test-Path $Ico) { $sc.IconLocation = "$Ico,0" }
  }
  $sc.WindowStyle = 1
  $sc.Save()
}

$Desktop = [Environment]::GetFolderPath("Desktop")
$StartMenu = Join-Path ([Environment]::GetFolderPath("StartMenu")) "Programs\CLASP"
New-Item -ItemType Directory -Force -Path $StartMenu | Out-Null

$deskLnk = Join-Path $Desktop "CLASP.lnk"
$startLnk = Join-Path $StartMenu "CLASP.lnk"
New-ClaspShortcut $deskLnk
New-ClaspShortcut $startLnk

Write-Output "OK desktop=$deskLnk"
Write-Output "OK startmenu=$startLnk"
if (Test-Path $Ico) { Write-Output "OK icon=$Ico" }
