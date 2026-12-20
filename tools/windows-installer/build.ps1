$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$node = (Get-Command node.exe -ErrorAction Stop).Source
$version = (& $node -p 'process.version')
$architecture = (& $node -p 'process.platform.concat(String.fromCharCode(45),process.arch)')
if ($LASTEXITCODE -ne 0 -or $architecture -ne 'win32-x64') { throw 'A working x64 Windows Node.js installation is required.' }
if ((Get-AuthenticodeSignature $node).Status -ne 'Valid') { throw 'The Node.js binary must have a valid Authenticode signature.' }
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $csc)) { throw '.NET Framework C# compiler not found.' }
$work = Join-Path ([IO.Path]::GetTempPath()) ('foh-installer-' + [guid]::NewGuid().ToString('N'))
$payload = Join-Path $work 'payload'
$output = Join-Path $root 'dist'
try {
    New-Item -ItemType Directory -Path $payload, $output -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $root 'src'), (Join-Path $root 'public') -Destination $payload -Recurse
    New-Item -ItemType Directory -Path (Join-Path $payload 'data') | Out-Null
    Copy-Item -LiteralPath (Join-Path $root 'data\mix-notes.example.json') -Destination (Join-Path $payload 'data')
    Copy-Item -LiteralPath (Join-Path $root 'package.json'), $node -Destination $payload
    $clientId = $env:FOH_PUBLIC_CLIENT_ID
    if ($clientId -and $clientId -notmatch '^[A-Za-z0-9._-]+$') { throw 'FOH_PUBLIC_CLIENT_ID contains invalid characters.' }
    [IO.File]::WriteAllText((Join-Path $payload 'oauth-client-id.txt'), "$clientId", [Text.Encoding]::ASCII)
    $licenseUrl = "https://raw.githubusercontent.com/nodejs/node/$version/LICENSE"
    Invoke-WebRequest -Uri $licenseUrl -OutFile (Join-Path $payload 'NODE-LICENSE.txt') -UseBasicParsing
    & $csc /nologo /target:winexe /platform:x64 /r:System.Windows.Forms.dll /r:System.Drawing.dll "/out:$payload\FOH Service Planner.exe" "$PSScriptRoot\Launcher.cs"
    if ($LASTEXITCODE -ne 0) { throw 'Launcher compilation failed.' }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = Join-Path $work 'payload.zip'
    [IO.Compression.ZipFile]::CreateFromDirectory($payload, $zip, [IO.Compression.CompressionLevel]::Optimal, $false)
    $name = if ($clientId) { 'FOH-Service-Planner-Setup.exe' } else { 'FOH-Service-Planner-Setup-PREVIEW.exe' }
    $setup = Join-Path $output $name
    $builtSetup = Join-Path $work $name
    & $csc /nologo /target:winexe /platform:x64 /r:System.Windows.Forms.dll /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll /r:Microsoft.CSharp.dll "/resource:$zip,payload.zip" "/out:$builtSetup" "$PSScriptRoot\Setup.cs"
    if ($LASTEXITCODE -ne 0) { throw 'Installer compilation failed.' }
    Move-Item -LiteralPath $builtSetup -Destination $setup -Force
    Write-Output "Built: $setup"
    if (-not $clientId) { Write-Warning 'Preview only: Planning Center OAuth client ID is not configured.' }
}
finally {
    if (Test-Path -LiteralPath $work) { Remove-Item -LiteralPath $work -Recurse -Force }
}
