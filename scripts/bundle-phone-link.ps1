$ErrorActionPreference='Stop'
# Use this PowerShell host's inbox archive and hashing modules even when
# electron-builder was started by Node under PowerShell 7.
$env:PSModulePath=Join-Path $PSHOME 'Modules'
$root=Split-Path -Parent $PSScriptRoot
$source=Join-Path $root 'phone-link'
$output=Join-Path $root 'build\desktop'
New-Item -ItemType Directory -Force -Path $output | Out-Null
& (Join-Path $source 'Publish.ps1')
if($LASTEXITCODE){throw 'CLASP Link publish failed.'}
$archive=Join-Path $source 'CLASP-Link-1.2.0-Windows-x64.zip'
$stage=Join-Path $output 'phone-link'
Expand-Archive -LiteralPath $archive -DestinationPath $stage -Force
$exe=Join-Path $stage 'CLASP-Link.exe'
$digest=(Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash
if ((Get-Content -LiteralPath (Join-Path $stage 'SHA256.txt') -Raw).Trim() -ne "$digest  CLASP-Link.exe") {
    throw 'CLASP Link archive verification failed.'
}
$notices=Get-ChildItem -LiteralPath (Join-Path $stage 'Licenses') -File | Sort-Object Name
if($notices.Count -lt 3){throw 'Missing .NET notices for CLASP Link.'}
@((Get-Content -LiteralPath (Join-Path $source 'README.txt') -Raw -Encoding UTF8)
  foreach($file in $notices){ $file.Name; Get-Content -LiteralPath $file.FullName -Raw -Encoding UTF8 }
) | Set-Content -LiteralPath (Join-Path $output 'CLASP-Link-Notices.txt') -Encoding UTF8
Copy-Item -LiteralPath $exe -Destination (Join-Path $output 'CLASP-Link.exe') -Force
