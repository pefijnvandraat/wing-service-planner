$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$installer = Join-Path $root 'dist\FOH-Service-Planner-Setup-PREVIEW.exe'
if (-not (Test-Path -LiteralPath $installer)) { throw 'Build the preview installer first.' }
$testDir = Join-Path ([IO.Path]::GetTempPath()) ('foh-installer-test-' + [guid]::NewGuid().ToString('N'))
try {
    New-Item -ItemType Directory -Path $testDir | Out-Null
    $result = Start-Process -FilePath $installer -ArgumentList @('--test-install', ('"' + $testDir + '"')) -PassThru -Wait
    if ($result.ExitCode -ne 0) { throw 'Installer extraction failed.' }
    $expected = @(
        'FOH Service Planner.exe', 'NODE-LICENSE.txt', 'node.exe', 'oauth-client-id.txt', 'package.json',
        'data\mix-notes.example.json', 'public\index.html',
        'src\cli.js', 'src\env.js', 'src\foh-planner.js', 'src\osc.js',
        'src\planning-center-client.js', 'src\planning-center-oauth.js', 'src\server.js',
        'src\users.js', 'src\wing-client.js'
    ) | Sort-Object
    $actual = @(Get-ChildItem -LiteralPath $testDir -Recurse -File | ForEach-Object { $_.FullName.Substring($testDir.Length + 1) } | Sort-Object)
    if (Compare-Object $expected $actual) { throw 'Installer contains missing or unexpected files.' }
    if ([IO.File]::ReadAllText((Join-Path $testDir 'oauth-client-id.txt')).Trim()) { throw 'The preview must not contain a client ID.' }
    $result = Start-Process -FilePath (Join-Path $testDir 'FOH Service Planner.exe') -ArgumentList '--smoke-test' -PassThru -Wait
    if ($result.ExitCode -ne 0) { throw 'Installed launcher failed to start the local server. Check whether port 4173 is in use.' }
    $result = Start-Process -FilePath (Join-Path $testDir 'FOH Service Planner.exe') -ArgumentList '--smoke-test-pat' -PassThru -Wait
    if ($result.ExitCode -ne 0) { throw 'Installed launcher failed to start personal-token mode.' }
    Write-Output 'Installer payload and launcher smoke test passed.'
}
finally {
    if (Test-Path -LiteralPath $testDir) { Remove-Item -LiteralPath $testDir -Recurse -Force }
}
