# Install CLASP CLI on PATH + Explorer "Open with CLASP" context menus.
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-shell.ps1
#   powershell ... -File scripts/install-shell.ps1 -RepoRoot "C:\path\to\clasp"
# Called automatically after `npm run dist`.

param(
  [string]$RepoRoot = ""
)

$ErrorActionPreference = "Stop"

if (-not $RepoRoot) {
  $RepoRoot = Split-Path -Parent $PSScriptRoot
}
$RepoRoot = (Resolve-Path $RepoRoot).Path

$LocalClasp = Join-Path $env:LOCALAPPDATA "CLASP"
$BinDir = Join-Path $LocalClasp "bin"
New-Item -ItemType Directory -Force -Path $BinDir | Out-Null

# Prefer packaged app (installer / win-unpacked), else this repo.
$PackagedCandidates = @(
  (Join-Path $RepoRoot "dist\win-unpacked\CLASP.exe"),
  (Join-Path $RepoRoot "release\win-unpacked\CLASP.exe"),
  (Join-Path $env:LOCALAPPDATA "Programs\CLASP\CLASP.exe"),
  (Join-Path ${env:ProgramFiles} "CLASP\CLASP.exe")
)
$HomeDir = $RepoRoot
$Exe = $null
foreach ($c in $PackagedCandidates) {
  if ($c -and (Test-Path $c)) {
    $Exe = $c
    $HomeDir = Split-Path -Parent $c
    if ((Split-Path -Leaf $HomeDir) -eq "win-unpacked") {
      $HomeDir = Split-Path -Parent $HomeDir
    }
    break
  }
}

# Install/repo root for finding CLASP.exe — NOT the app config dir (that is ~/.clasp via CLASP_HOME).
Set-Content -Path (Join-Path $LocalClasp "clasp-home.txt") -Value $RepoRoot -Encoding ASCII -NoNewline

# Wrapper on PATH — always use repo scripts\clasp.cmd (resolves packaged/repo at runtime).
$SrcCmd = Join-Path $RepoRoot "scripts\clasp.cmd"
if (-not (Test-Path $SrcCmd)) {
  throw "missing $SrcCmd"
}
Copy-Item -Force $SrcCmd (Join-Path $BinDir "clasp.cmd")

# User PATH: ensure %LOCALAPPDATA%\CLASP\bin
$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if (-not $userPath) { $userPath = "" }
$parts = $userPath -split ";" | Where-Object { $_ -and $_.Trim() }
if ($parts -notcontains $BinDir) {
  $newPath = ($parts + $BinDir) -join ";"
  [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
  Write-Output "OK PATH+=$BinDir (new terminals pick this up)"
} else {
  Write-Output "OK PATH already has $BinDir"
}

# Explorer context menus (current user — no admin)
$icon = Join-Path $RepoRoot "assets\icon.ico"
if (-not (Test-Path $icon)) { $icon = "" }

function Set-ClaspMenu([string]$keyPath, [string]$command) {
  New-Item -Path $keyPath -Force | Out-Null
  Set-ItemProperty -Path $keyPath -Name "(default)" -Value "Open with CLASP"
  if ($icon) {
    Set-ItemProperty -Path $keyPath -Name "Icon" -Value $icon
  }
  $cmdKey = Join-Path $keyPath "command"
  New-Item -Path $cmdKey -Force | Out-Null
  Set-ItemProperty -Path $cmdKey -Name "(default)" -Value $command
}

$claspCmd = Join-Path $BinDir "clasp.cmd"
# Explorer: call the .cmd via cmd so batch runs; avoid nested "" quoting quirks.
$folderCmd = "cmd.exe /d /c call `"$claspCmd`" `"%1`""
$bgCmd = "cmd.exe /d /c call `"$claspCmd`" `"%V`""
# Folder: right-click a folder
Set-ClaspMenu `
  "HKCU:\Software\Classes\Directory\shell\CLASP" `
  $folderCmd
# Background: right-click empty space inside a folder
Set-ClaspMenu `
  "HKCU:\Software\Classes\Directory\Background\shell\CLASP" `
  $bgCmd

Write-Output "OK context menu: Directory + Directory\Background -> Open with CLASP"
Write-Output "OK clasp-home=$RepoRoot"
if ($Exe) { Write-Output "OK packaged exe seen: $Exe" }
else { Write-Output "OK using repo launch (packaged CLASP.exe not found yet - clasp.cmd still works)" }
Write-Output 'Try: clasp   or   clasp "C:\some\folder"'
Write-Output "Note: open a NEW terminal for PATH; Explorer menus work immediately."
