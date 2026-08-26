[CmdletBinding()]
param(
    [switch]$SkipChecks,
    [switch]$Offline,
    [switch]$AllowDirty,
    [switch]$UseExistingRelease,
    [string]$Version,
    [string]$ReleaseRoot,
    [string]$NodeRuntimeRoot,
    [string]$PythonRuntimeRoot,
    [string]$NodeModulesRoot
)

$ErrorActionPreference = 'Stop'
$sourceRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
. (Join-Path $PSScriptRoot 'release-version.ps1')
$Version = Resolve-ReleaseVersion -SourceRoot $sourceRoot -RequestedVersion $Version
if ($AllowDirty) {
    throw 'Installer builds cannot use -AllowDirty. Commit the verified source before building a distributable installer.'
}
$artifactsRoot = Join-Path $sourceRoot 'artifacts'
if ([string]::IsNullOrWhiteSpace($ReleaseRoot)) {
    $ReleaseRoot = Join-Path $artifactsRoot 'release\KA-Asset-Batch'
}
$releaseRoot = [System.IO.Path]::GetFullPath($ReleaseRoot)
$requiredReleasePrefix = [System.IO.Path]::GetFullPath($artifactsRoot).TrimEnd('\') + '\'
if (-not $releaseRoot.StartsWith($requiredReleasePrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Installer Release directory must stay under $artifactsRoot; received $releaseRoot"
}
$prerequisiteRoot = Join-Path $artifactsRoot 'prerequisites'
$installerRoot = Join-Path $artifactsRoot 'installer'

Push-Location $sourceRoot
try {
    if (-not $SkipChecks) {
        & npm.cmd run check
        if ($LASTEXITCODE -ne 0) { throw "Full verification failed with exit code $LASTEXITCODE" }
    }
    if (-not $UseExistingRelease) {
        & (Join-Path $PSScriptRoot 'build-release.ps1') -Version $Version -OutputRoot $releaseRoot -NodeRuntimeRoot $NodeRuntimeRoot -PythonRuntimeRoot $PythonRuntimeRoot -NodeModulesRoot $NodeModulesRoot -Offline:$Offline
        if ($LASTEXITCODE -ne 0) { throw "Release build failed with exit code $LASTEXITCODE" }
    }
}
finally {
    Pop-Location
}

New-Item -ItemType Directory -Path $prerequisiteRoot,$installerRoot -Force | Out-Null

. (Join-Path $PSScriptRoot 'verify-release.ps1')
$releaseManifest = Assert-ReleasePayload -ReleaseRoot $releaseRoot -ExpectedVersion $Version -SourceRoot $sourceRoot -RequireCleanSourceMatch
Write-Host "INSTALLER_PAYLOAD_VERSION=$($releaseManifest.version)"
Write-Host "INSTALLER_PAYLOAD_FILES=$($releaseManifest.fileCount)"

$webViewBootstrapper = Join-Path $prerequisiteRoot 'MicrosoftEdgeWebview2Setup.exe'
if (-not (Test-Path -LiteralPath $webViewBootstrapper)) {
    Invoke-WebRequest -UseBasicParsing -Uri 'https://go.microsoft.com/fwlink/p/?LinkId=2124703' -OutFile $webViewBootstrapper
}
$signature = Get-AuthenticodeSignature -LiteralPath $webViewBootstrapper
if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'Microsoft') {
    throw "Microsoft WebView2 bootstrapper signature validation failed: $($signature.Status)"
}

$isccCandidates = @(
    (Join-Path $env:LOCALAPPDATA 'Programs\Inno Setup 6\ISCC.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 6\ISCC.exe'),
    (Join-Path $env:ProgramFiles 'Inno Setup 6\ISCC.exe')
)
$iscc = $isccCandidates | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1
if (-not $iscc) { throw 'Inno Setup 6 (ISCC.exe) was not found. Install JRSoftware.InnoSetup first.' }

& $iscc "/DMyAppVersion=$Version" "/DReleaseDir=$releaseRoot" "/DPrerequisiteDir=$prerequisiteRoot" "/DOutputDir=$installerRoot" (Join-Path $PSScriptRoot 'installer.iss')
if ($LASTEXITCODE -ne 0) { throw "Installer compile failed with exit code $LASTEXITCODE" }

$installer = Get-ChildItem -LiteralPath $installerRoot -Filter "KA-Asset-Batch-Setup-$Version.exe" | Select-Object -First 1
if (-not $installer) { throw 'Installer compile finished but the expected output file was not found.' }
$hash = (Get-FileHash -LiteralPath $installer.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
$hashLine = "$hash  $($installer.Name)"
$hashLine | Set-Content -LiteralPath (Join-Path $installerRoot 'SHA256SUMS.txt') -Encoding ASCII
$updateManifest = [ordered]@{
    schemaVersion = 1
    product = 'KA Asset Batch'
    version = $Version
    target = 'win-x64'
    asset = [ordered]@{
        name = $installer.Name
        bytes = $installer.Length
        sha256 = $hash
    }
    checksumAsset = 'SHA256SUMS.txt'
}
$updateManifestPath = Join-Path $installerRoot 'update-manifest.json'
$updateManifestJson = $updateManifest | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText(
    $updateManifestPath,
    $updateManifestJson + [Environment]::NewLine,
    [Text.UTF8Encoding]::new($false)
)

$allowedInstallerOutputs = @(
    $installer.Name,
    'SHA256SUMS.txt',
    'update-manifest.json'
)
Get-ChildItem -LiteralPath $installerRoot -Force |
    Where-Object { $_.Name -notin $allowedInstallerOutputs } |
    ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force }
$actualInstallerOutputs = @(
    Get-ChildItem -LiteralPath $installerRoot -Force |
        ForEach-Object { $_.Name } |
        Sort-Object
)
$expectedInstallerOutputs = @($allowedInstallerOutputs | Sort-Object)
if (Compare-Object -ReferenceObject $expectedInstallerOutputs -DifferenceObject $actualInstallerOutputs) {
    throw 'Installer output directory contains stale or unexpected artifacts.'
}

Write-Host "INSTALLER_READY=$($installer.FullName)"
Write-Host "INSTALLER_SHA256=$hash"
Write-Host "UPDATE_MANIFEST_READY=$(Join-Path $installerRoot 'update-manifest.json')"
