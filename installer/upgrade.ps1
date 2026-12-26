# Windows PowerShell 5.1. Invoked from the embedded installer, never from the
# installation being replaced. Do not follow links or walk the existing tree.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Install','Remove','Register','Unregister')][string]$Action,
    [Parameter(Mandatory)][string]$Target,
    [string]$Stage,
    [switch]$ReportPathChange
)
# An updater launched from PowerShell 7 can pass its incompatible modules
# through NSIS to Windows PowerShell. Use only this helper's inbox modules.
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath($Target).TrimEnd('\')
if ($root -notmatch '^[A-Za-z]:\\.+') { throw 'CLASP requires its own local directory.' }
$receipt = '.clasp-installed.json'
$version = [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss') + '-' + [Guid]::NewGuid().ToString('N').Substring(0,8)
$backup = Join-Path $root ".clasp-upgrades\$version"

function Assert-NormalPath([string]$Name) {
    $part = $Name
    while ($part) {
        try {
            if ([IO.File]::GetAttributes($part) -band [IO.FileAttributes]::ReparsePoint) {
                throw "Linked install path is not a safe update target: $part"
            }
        } catch [IO.FileNotFoundException] {
        } catch [IO.DirectoryNotFoundException] {
        }
        $part = [IO.Path]::GetDirectoryName($part)
    }
}
function Assert-PayloadName([string]$Name) {
    # Never use a path from an existing receipt as authority to delete user data.
    if ($Name -notmatch '^(CLASP\.exe|Uninstall CLASP\.exe|uninstallerIcon\.ico|chrome_(100|200)_percent\.pak|icudtl\.dat|LICENSE\.electron\.txt|LICENSES\.chromium\.html|resources\.pak|snapshot_blob\.bin|v8_context_snapshot\.bin|vk_swiftshader_icd\.json|(d3dcompiler_47|ffmpeg|libEGL|libGLESv2|vk_swiftshader|vulkan-1)\.dll|locales\\[\w-]+\.pak|resources\\(app\.asar|clasped-runtime\.zip|CLASP-Link\.exe|CLASP-Link-Notices\.txt|clasp-mobile-link\.py|clasped-tuning\\desktop_(bridge|tuning)\.py|app-update\.yml|clasp(-cli)?\.cmd|elevate\.exe|design-dna\\[\w-]+\.(json|cjs|js)))\z') {
        throw "Unexpected application file: $Name"
    }
}
function Get-Digest([string]$Name) {
    return (Get-FileHash -LiteralPath $Name -Algorithm SHA256).Hash
}
# One shared grace period, not a separate timeout per installed file.
$script:remainingWait = 5000
function Wait-ForRelease {
    if ($script:remainingWait -le 0) { return $false }
    $script:remainingWait -= 250
    Start-Sleep -Milliseconds 250
    return $true
}
function Get-ActiveApplication {
    # A previous CLASP session may have left its independent Link window
    # open. Another installation's process must not block this directory.
    foreach ($process in Get-Process -Name 'CLASP-Link','CLASP','electron' -ErrorAction SilentlyContinue) {
        if ($process.Id -eq $PID) { continue }
        $executable = $process.Path
        if (!$executable) {
            # The NSIS host can be 32-bit and the target process 64-bit.
            $info = Get-CimInstance Win32_Process -Filter "ProcessId=$($process.Id)" -ErrorAction SilentlyContinue
            if ($info) { $executable = $info.ExecutablePath }
        }
        if (!$executable) { continue }
        if ($executable -eq "$root\resources\CLASP-Link.exe") {
            return "Close CLASP Link (PID $($process.Id)). It is still using resources\CLASP-Link.exe."
        }
        if ($executable -eq "$root\CLASP.exe" -or $executable -eq "$root\electron.exe") {
            return "Save your work and close CLASP ($($process.ProcessName).exe, PID $($process.Id))."
        }
    }
}
function Confirm-Available([string]$Name) {
    if ([IO.Directory]::Exists($Name)) { throw "File collides with existing directory: $Name" }
    while ([IO.File]::Exists($Name)) {
        try {
            $handle = [IO.File]::Open($Name, 'Open', 'Read', 'None')
            $handle.Dispose()
            return
        } catch [IO.IOException] {
            if (($_.Exception.GetBaseException().HResult -band 65535) -notin 32,33) { throw }
            if (Wait-ForRelease) { continue }
            $active = Get-ActiveApplication
            if ($active) { Write-Output $active }
            elseif ($Name -eq "$root\resources\CLASP-Link.exe") { Write-Output 'CLASP-Link.exe is in use. Close CLASP Link.' }
            else { Write-Output "File in use: $Name" }
            exit 32
        }
    }
}
function Get-PathEntries([string]$Raw,[string]$Bin,[bool]$Remove) {
    $parts = @($Raw.Split(';'))
    $next = @()
    $matched = $false
    foreach ($part in $parts) {
        $resolved = [Environment]::ExpandEnvironmentVariables($part.Trim().Trim('"')).TrimEnd('\')
        if (!$matched -and $resolved -eq $Bin) {
            $matched = $true
            if ($Remove) { continue }
        }
        $next += $part
    }
    if (!$Remove -and !$matched) {
        if (!$Raw) { return $Bin }
        return $Raw + ';' + $Bin
    }
    return ($next -join ';')
}
$script:cliPathChanged = $false
function Set-ShellRegistration {
    $bin = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'CLASP\bin'
    $shim = Join-Path $bin 'clasp.cmd'
    Assert-NormalPath $shim
    $environment = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
    $marker = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Software\CLASP')
    try {
        # Read without expanding other variables, including when PATH exceeds
        # NSIS_MAX_STRLEN. Remove only an entry we previously appended.
        $raw = $environment.GetValue('Path', $null, 'DoNotExpandEnvironmentNames')
        $kind = if ($null -eq $raw) { 'ExpandString' } else { $environment.GetValueKind('Path') }
        $owned = $marker.GetValue('CliPathOwned', '0') -eq '1'
        $oldDigest = $marker.GetValue('CliShimSHA256', '')
        if ($Action -eq 'Register') {
            [void][IO.Directory]::CreateDirectory($bin)
            $source = Join-Path $root 'resources\clasp-cli.cmd'
            $newDigest = Get-Digest $source
            if ([IO.File]::Exists($shim)) {
                $current = Get-Digest $shim
                # 0.3 used this exact shim with a literal per-user PATH entry.
                $legacy = !$oldDigest -and $current -eq '6301315891916CAF86390EEC39FEC5D06B309BBABC1481ED939C76FF2159B683'
                if ($legacy -and ([string]$raw).Split(';') -contains '%LOCALAPPDATA%\CLASP\bin') {
                    $marker.SetValue('CliPathOwned','1')
                }
                if (!$legacy -and $current -ne $oldDigest -and $current -ne $newDigest) {
                    [IO.File]::Copy($shim, "$shim.$version.bak")
                }
            }
            $tmp = "$shim.$version.tmp"
            [IO.File]::Copy($source, $tmp)
            if ([IO.File]::Exists($shim)) { [IO.File]::Replace($tmp, $shim, [NullString]::Value) }
            else { [IO.File]::Move($tmp,$shim) }
            $marker.SetValue('CliShimSHA256',$newDigest)
            $next = Get-PathEntries $raw $bin $false
            if ($next -cne [string]$raw) {
                $environment.SetValue('Path',$next,$kind)
                $script:cliPathChanged = $true
                $marker.SetValue('CliPathOwned','1')
            }
        } else {
            if ($owned) {
                $next = Get-PathEntries $raw $bin $true
                if ($next -cne [string]$raw) {
                    $environment.SetValue('Path',$next,$kind)
                    $script:cliPathChanged = $true
                }
            }
            if ($oldDigest -and [IO.File]::Exists($shim) -and (Get-Digest $shim) -eq $oldDigest) {
                [IO.File]::Delete($shim)
            }
            $marker.DeleteValue('CliShimSHA256',$false)
            $marker.DeleteValue('CliPathOwned',$false)
        }
    } finally { $environment.Dispose(); $marker.Dispose() }
}

Assert-NormalPath $root
if ($Action -in 'Register','Unregister') {
    Set-ShellRegistration
    # Only the bundled NSIS caller requests the extra success code.
    if ($ReportPathChange -and $script:cliPathChanged) { exit 10 }
    exit 0
}
while ($active = Get-ActiveApplication) {
    if (!(Wait-ForRelease)) {
        Write-Output $active
        exit 32
    }
}

$previous = @{}
$manifest = Join-Path $root $receipt
Assert-NormalPath $manifest
Confirm-Available $manifest
if ([IO.File]::Exists($manifest)) {
    $prior = [IO.File]::ReadAllText($manifest) | ConvertFrom-Json
    if ($prior.format -ne 1 -or $prior.product -ne 'CLASP') { throw 'Invalid CLASP receipt.' }
    foreach ($entry in $prior.files) {
        Assert-PayloadName $entry.name
        if ($entry.hash -notmatch '^[0-9a-f]{64}$') { throw 'Invalid file hash.' }
        $previous[$entry.name] = $entry.hash
    }
}
if ($Action -eq 'Remove') {
    # Only delete unchanged files that this installer actually deployed.
    if (!$previous.Count) { throw 'Missing CLASP installation receipt.' }
    $remove = @()
    foreach ($name in $previous.Keys) {
        $file = Join-Path $root $name
        Assert-NormalPath $file
        Confirm-Available $file
        if ([IO.File]::Exists($file) -and (Get-Digest $file) -eq $previous[$name]) { $remove += $file }
    }
    foreach ($file in $remove) { [IO.File]::Delete($file) }
    [IO.File]::Delete($manifest)
    foreach ($folder in 'resources\design-dna','resources\clasped-tuning','resources','locales') {
        $dir = Join-Path $root $folder
        Assert-NormalPath $dir
        if ([IO.Directory]::Exists($dir) -and ![IO.Directory]::GetFileSystemEntries($dir).Length) {
            [IO.Directory]::Delete($dir)
        }
    }
    exit 0
}

$sourceDir = [IO.Path]::GetFullPath($Stage).TrimEnd('\')
Assert-NormalPath $sourceDir
Assert-NormalPath $backup
if ($sourceDir -eq $root -or $sourceDir.StartsWith("$root\",[StringComparison]::OrdinalIgnoreCase) -or
    $root.StartsWith("$sourceDir\",[StringComparison]::OrdinalIgnoreCase)) { throw 'Overlapping installer paths.' }
foreach ($name in 'CLASP.exe','resources\app.asar','resources\clasped-runtime.zip','resources\CLASP-Link.exe','resources\CLASP-Link-Notices.txt','resources\clasp-mobile-link.py','resources\clasped-tuning\desktop_bridge.py','resources\clasped-tuning\desktop_tuning.py','resources\clasp-cli.cmd','Uninstall CLASP.exe') {
    $incoming = Join-Path $sourceDir $name
    if (![IO.File]::Exists($incoming) -or !(Get-Item -LiteralPath $incoming).Length) { throw "Incomplete package. Missing $name" }
}
# Original 0.3.0 settings shipped before receipts existed. Keep local edits
# active and leave a new default beside the recovery copy for manual merging.
$defaults = @{
    'resources\design-dna\mechanisms.json'='853E1DF135DECEAF851BFDD06CF116243AC29B5ACE80CB55732C51369098E83B'
    'resources\design-dna\sites.json'='C83F010E2FAD6559EF0C95FD8195B11977E687A91ED260FF1402327C98E6E509'
    'resources\design-dna\venues.json'='013C2BA4FE805AA5D511FC4EB3F347EA680285CC022A4E45B16CC618DCE27D4E'
}
$files = @()
$changes = @()
foreach ($item in Get-ChildItem -LiteralPath $sourceDir -File -Recurse -Force) {
    $name = $item.FullName.Substring($sourceDir.Length+1)
    Assert-PayloadName $name
    $file = Join-Path $root $name
    Assert-NormalPath $file
    Confirm-Available $file
    $new = Get-Digest $item.FullName
    $old = if ([IO.File]::Exists($file)) { Get-Digest $file }
    if ($old -and $old -ne $new -and $name -like 'resources\design-dna\*.json' -and
        $old -ne $previous[$name] -and $old -ne $defaults[$name]) {
        $copy = Join-Path $backup "incoming\$name"
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($copy))
        [IO.File]::Copy($item.FullName,$copy)
        Write-Output "Kept customized $name. Incoming default saved in $copy"
        continue
    }
    $files += @{name=$name;hash=$new}
    if ($new -ne $old) { $changes += $name }
}
$record = @{format=1;product='CLASP';files=$files} | ConvertTo-Json -Depth 4 -Compress
[IO.File]::WriteAllText((Join-Path $sourceDir $receipt),$record)
$changes += $receipt
$done = [Collections.Generic.Stack[object]]::new()
try {
    foreach ($name in $changes) {
        $file = Join-Path $root $name
        $before = Join-Path $backup "previous\$name"
        $incoming = Join-Path $sourceDir $name
        $dir = [IO.Path]::GetDirectoryName($file)
        [void][IO.Directory]::CreateDirectory($dir)
        $temporary = Join-Path $dir ".clasp-$version.tmp"
        # Copy to the target volume first. Replace preserves a recovery copy
        # of every collision, including a locally patched app.asar or DLL.
        try {
            [IO.File]::Copy($incoming,$temporary)
            if ([IO.File]::Exists($file)) {
                [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($before))
                [IO.File]::Replace($temporary,$file,$before)
            } else {
                [IO.File]::Move($temporary,$file)
            }
            $done.Push(@{file=$file;before=$before})
        } finally {
            if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) }
        }
    }
} catch {
    $failure = $_
    while ($done.Count) {
        $step = $done.Pop()
        try {
            if ([IO.File]::Exists($step.before)) {
                [IO.File]::Replace($step.before,$step.file,[NullString]::Value)
            } else { [IO.File]::Delete($step.file) }
        } catch { Write-Warning "Could not roll back $($step.file). Recovery location: $backup" }
    }
    throw $failure
}
if ([IO.Directory]::Exists($backup)) { Write-Output "CLASP update recovery files: $backup" }
