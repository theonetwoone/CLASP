# Windows-only regression for the embedded Install helper. Uses an isolated
# synthetic installation. No registry operations, real CLASP or NSIS launch.
$ErrorActionPreference = 'Stop'
$helper = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\installer\upgrade.ps1'))
$base = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
$id = 'CLASP-updater-locks-' + [Guid]::NewGuid().ToString('N')
$qa = Join-Path $base $id
$target = Join-Path $qa 'CLASP test [local]'
$stage = Join-Path $qa 'payload'
$hostExe = Join-Path $env:WINDIR 'SysWOW64\WindowsPowerShell\v1.0\powershell.exe'
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$link = Join-Path $target 'resources\CLASP-Link.exe'
$marker = Join-Path $qa 'finished'
$probes = @()
function Invoke-OverlayCheck([int]$Expected) {
    $result = & $hostExe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $helper -Action Install -Target $target -Stage $stage
    if ($LASTEXITCODE -ne $Expected) { throw "Install expected $Expected, got $LASTEXITCODE. $result" }
    return ($result -join ' ')
}
function Start-UpdateProbe([string]$Path, [int]$Milliseconds) {
    return Start-Process -FilePath $Path -WindowStyle Hidden -PassThru -WorkingDirectory $qa -ArgumentList "$Milliseconds"
}
New-Item -ItemType Directory -Path $qa | Out-Null
try {
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $link))
    [void][IO.Directory]::CreateDirectory("$stage\resources\clasped-tuning")
    foreach ($name in 'CLASP.exe','resources\app.asar','resources\clasped-runtime.zip','resources\CLASP-Link.exe','resources\CLASP-Link-Notices.txt','resources\clasp-mobile-link.py','resources\clasped-tuning\desktop_bridge.py','resources\clasped-tuning\desktop_tuning.py','resources\clasp-cli.cmd','Uninstall CLASP.exe') {
        [IO.File]::WriteAllText("$stage\$name","fixture $name")
    }
    [IO.File]::WriteAllText("$qa\Probe.cs", @'
using System;
using System.IO;
using System.Threading;
class Probe {
    static void Main(string[] args) {
        int ms = int.Parse(args[0]);
        while (ms > 0 && !File.Exists("finished")) { Thread.Sleep(100); ms -= 100; }
    }
}
'@)
    & $compiler /nologo /target:winexe /platform:x64 "/out:$link" "$qa\Probe.cs"
    if ($LASTEXITCODE) { throw 'Fixture compile failed' }
    $other = Join-Path $qa 'CLASP-Link.exe'
    [IO.File]::Copy($link, $other)
    $probe = Start-UpdateProbe $link 30000
    $probes += $probe
    $message = Invoke-OverlayCheck 32
    if ($message -notlike "*CLASP Link (PID $($probe.Id))*" -or $probe.HasExited -or [IO.File]::Exists("$target\CLASP.exe")) {
        throw "Expected a specific Link blocker before any writes. $message"
    }
    Write-Output 'PASS detached Link is named by PID, with no writes or forced shutdown'
    [IO.File]::WriteAllText($marker,'')
    if (!$probe.WaitForExit(3000)) { throw 'Fixture did not finish' }
    [IO.File]::Delete($marker)
    $probes += Start-UpdateProbe $other 20000
    $short = Start-UpdateProbe $link 2200
    $probes += $short
    [void](Invoke-OverlayCheck 0)
    if (!$short.HasExited -or $probes[1].HasExited -or [IO.File]::ReadAllText($link) -ne 'fixture resources\CLASP-Link.exe') {
        throw 'Expected same-path transient lock to clear and unrelated instance to stay open'
    }
    Write-Output 'PASS transient lock clears, same-named foreign copy stays open, overlay succeeds'
} finally {
    [IO.File]::WriteAllText($marker,'')
    foreach ($probe in $probes) { [void]$probe.WaitForExit(3000); $probe.Dispose() }
    $resolved = (Resolve-Path -LiteralPath $qa).Path
    if ([IO.Path]::GetDirectoryName($resolved) -eq $base -and [IO.Path]::GetFileName($resolved) -ceq $id) {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
