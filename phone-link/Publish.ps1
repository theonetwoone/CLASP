param(
    [switch]$AllowNuGet,
    [string]$PublishedDirectory
)
$ErrorActionPreference='Stop'
$env:DOTNET_NOLOGO='1'
$env:DOTNET_CLI_TELEMETRY_OPTOUT='1'
$env:DOTNET_GENERATE_ASPNET_CERTIFICATE='false'
$env:DOTNET_SKIP_FIRST_TIME_EXPERIENCE='1'
$project=Join-Path $PSScriptRoot 'ClaspLink.csproj'
$id=[guid]::NewGuid().ToString('N')
$stage=Join-Path $env:TEMP "clasp-link-package-$id"
$archive=Join-Path $PSScriptRoot 'CLASP-Link-1.2.0-Windows-x64.zip'
New-Item -ItemType Directory -Path $stage|Out-Null
try{
    if(!$PublishedDirectory){
        $options=@('--configfile',(Join-Path $PSScriptRoot 'NuGet.Config'))
        if($AllowNuGet){$options+=@('--source','https://api.nuget.org/v3/index.json')}
        dotnet restore $project @options
        if($LASTEXITCODE){throw 'Restore failed. Install .NET 10 SDK and the Windows x64 runtime packs or explicitly use -AllowNuGet.'}
        dotnet publish $project -c Release --no-restore -o $stage
        if($LASTEXITCODE){throw 'Publish failed.'}
    }else{
        Copy-Item -LiteralPath (Join-Path $PublishedDirectory 'CLASP-Link.exe') -Destination $stage
    }
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'README.txt') -Destination $stage
    $assets=Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'obj\project.assets.json')|ConvertFrom-Json
    $cache=$assets.packageFolders.PSObject.Properties.Name|Select-Object -First 1
    $runtimeFile=Join-Path $PSScriptRoot 'bin\Release\net10.0-windows\win-x64\CLASP-Link.runtimeconfig.json'
    $versions=(Get-Content -Raw -LiteralPath $runtimeFile|ConvertFrom-Json).runtimeOptions.includedFrameworks
    if($versions.Count -lt 3){throw 'Missing runtime versions.'}
    $licenses=New-Item -ItemType Directory -Path (Join-Path $stage 'Licenses')
    foreach($runtime in $versions){
        $package=Join-Path $cache ("{0}.Runtime.win-x64\{1}" -f $runtime.name,$runtime.version)
        if(!(Test-Path -LiteralPath $package)){throw "Missing runtime notices for $($runtime.name)"}
        $notices=Get-ChildItem -LiteralPath $package -File | Where-Object Name -Match '^(LICENSE|THIRD-PARTY-NOTICES)(.txt)?$'
        if(!$notices){throw 'Runtime notice missing.'}
        foreach($notice in $notices){
            $out=Join-Path $licenses.FullName ("{0}-{1}-{2}" -f $runtime.name,$runtime.version,$notice.Name)
            Copy-Item -LiteralPath $notice.FullName -Destination $out
        }
    }
    $digest=(Get-FileHash (Join-Path $stage 'CLASP-Link.exe')).Hash
    "$digest  CLASP-Link.exe"|Set-Content -Encoding ascii -LiteralPath (Join-Path $stage 'SHA256.txt')
    Compress-Archive -Path "$stage\*" -DestinationPath $archive -CompressionLevel Fastest -Force
    Get-FileHash -LiteralPath $archive | Format-List Path,Hash
    Write-Output "CLASP-Link.exe   $digest"
}finally{
    if((Split-Path -Parent (Resolve-Path -LiteralPath $stage).Path) -eq (Resolve-Path -LiteralPath $env:TEMP).Path.TrimEnd('\') -and (Split-Path -Leaf $stage) -ceq "clasp-link-package-$id"){
        Remove-Item -LiteralPath $stage -Recurse -Force
    }
}
