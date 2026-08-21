[CmdletBinding()]
param(
    [string]$ReleaseRoot,
    [string]$DataRoot
)

$ErrorActionPreference = 'Stop'
$sourceRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$artifactsRoot = [System.IO.Path]::GetFullPath((Join-Path $sourceRoot 'artifacts'))
if ([string]::IsNullOrWhiteSpace($ReleaseRoot)) {
    $ReleaseRoot = Join-Path $artifactsRoot 'release\KA-Asset-Batch'
}
if ([string]::IsNullOrWhiteSpace($DataRoot)) {
    $DataRoot = Join-Path $artifactsRoot 'debug-data\packaged'
}
$ReleaseRoot = [System.IO.Path]::GetFullPath($ReleaseRoot)
$DataRoot = [System.IO.Path]::GetFullPath($DataRoot)

. (Join-Path $PSScriptRoot 'verify-release.ps1')
$manifest = Assert-ReleasePayload -ReleaseRoot $ReleaseRoot -SourceRoot $sourceRoot -RequireCleanSourceMatch
$executable = Join-Path $ReleaseRoot 'KA.PromptStudio.exe'
if (-not (Test-Path -LiteralPath $executable -PathType Leaf)) {
    throw "Release Payload is missing the desktop executable: $executable"
}

New-Item -ItemType Directory -Path $DataRoot -Force | Out-Null
$previousDataRoot = $env:KA_PROMPT_STUDIO_DATA_ROOT
$previousDevTools = $env:KA_PROMPT_STUDIO_DEVTOOLS
try {
    $env:KA_PROMPT_STUDIO_DATA_ROOT = $DataRoot
    $env:KA_PROMPT_STUDIO_DEVTOOLS = '1'
    Write-Host "PACKAGED_DEBUG_VERSION=$($manifest.version)"
    Write-Host "PACKAGED_DEBUG_PAYLOAD=$ReleaseRoot"
    Write-Host "PACKAGED_DEBUG_DATA=$DataRoot"
    & $executable
    if ($LASTEXITCODE -ne 0) {
        throw "Packaged Debug exited with code $LASTEXITCODE."
    }
}
finally {
    $env:KA_PROMPT_STUDIO_DATA_ROOT = $previousDataRoot
    $env:KA_PROMPT_STUDIO_DEVTOOLS = $previousDevTools
}
