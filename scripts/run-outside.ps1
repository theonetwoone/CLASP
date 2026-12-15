# run-outside.ps1 — sync the built app from this dev checkout to its install location and launch it.
#
# WHY THIS EXISTS
# Chromium/Electron cannot start when its files live under this dev workspace root: the same
# bytes run from anywhere else. MEASURED 2026-11-12: electron.exe from
# `%LOCALAPPDATA%\Programs\CLASP` prints v31.7.7 and opens the window; the identical binary under
# `C:\Users\example-user\Desktop\0010\clasp - Kopi (2)` exits 0x80000003 during Chromium startup, and so did
# every copy placed anywhere inside that folder. Node and other executables run fine there, so this
# is Chromium-specific, not a general permission problem.
#
# So: build here, run there. This script mirrors the compiled output into the install and starts it.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\run-outside.ps1
#   ... -NoLaunch     # sync only
#   ... -InstallDir <dir>
[CmdletBinding()]
param(
  [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Programs\CLASP'),
  [switch]$NoLaunch,
  [switch]$SkipBuild
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $root

$electron = Join-Path $InstallDir 'node_modules\electron\dist\electron.exe'
if (-not (Test-Path -LiteralPath $electron)) {
  throw "CLASP runtime not found at $InstallDir. Expected $electron. Re-run the install step first."
}

if (-not $SkipBuild) {
  Write-Host '[clasp] building (tsc + desktop bundle + provenance) ...'
  & npm run build
  if ($LASTEXITCODE -ne 0) { throw "build failed with exit code $LASTEXITCODE" }
}

# Mirror only what the app actually loads at runtime.
$mirror = @('dist', 'assets', 'native', 'package.json')
foreach ($item in $mirror) {
  $source = Join-Path $root $item
  if (-not (Test-Path -LiteralPath $source)) { continue }
  if ((Get-Item -LiteralPath $source).PSIsContainer) {
    robocopy $source (Join-Path $InstallDir $item) /MIR /NFL /NDL /NJH /NJS /NP /R:1 /W:1 | Out-Null
  } else {
    Copy-Item -LiteralPath $source -Destination (Join-Path $InstallDir $item) -Force
  }
  if ($LASTEXITCODE -ge 8) { throw "robocopy failed for $item with exit code $LASTEXITCODE" }
}
Write-Host "[clasp] synced build -> $InstallDir"

if ($NoLaunch) { return }

$running = @(Get-Process -Name electron -ErrorAction SilentlyContinue)
if ($running.Count -gt 0) {
  Write-Host '[clasp] CLASP is already running - close it first to load the new build, then launch again.'
  return
}

$launcher = Join-Path $InstallDir 'launch-clasp.vbs'
if (-not (Test-Path -LiteralPath $launcher)) { throw "launcher missing: $launcher" }
Start-Process -FilePath (Join-Path $env:WINDIR 'System32\wscript.exe') -ArgumentList ('"' + $launcher + '"')
Write-Host '[clasp] launched'
