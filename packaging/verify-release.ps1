$ErrorActionPreference = 'Stop'

function Assert-ReleasePayload {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)]
        [string]$ReleaseRoot,
        [string]$ExpectedVersion,
        [string]$SourceRoot,
        [switch]$RequireCleanSourceMatch
    )

    $root = [System.IO.Path]::GetFullPath($ReleaseRoot)
    if (-not (Test-Path -LiteralPath $root -PathType Container)) {
        throw "Release Payload does not exist: $root"
    }

    $manifestPath = Join-Path $root 'release-manifest.json'
    if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
        throw "Release Payload is missing release-manifest.json: $root"
    }
    try {
        $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
    }
    catch {
        throw "Release Payload manifest cannot be read: $($_.Exception.Message)"
    }

    if ($manifest.product -ne 'KA Asset Batch' -or $manifest.target -ne 'win-x64') {
        throw 'Release Payload manifest has an unexpected product or target.'
    }
    if ([string]::IsNullOrWhiteSpace([string]$manifest.version)) {
        throw 'Release Payload manifest is missing its version.'
    }
    if (-not [string]::IsNullOrWhiteSpace($ExpectedVersion) -and
        -not [string]::Equals([string]$manifest.version, $ExpectedVersion, [System.StringComparison]::Ordinal)) {
        throw "Release Payload version mismatch: expected $ExpectedVersion, found $($manifest.version)."
    }

    $entries = @($manifest.files)
    if ($manifest.fileCount -ne $entries.Count -or $entries.Count -lt 100) {
        throw "Release Payload file count is invalid: manifest $($manifest.fileCount), entries $($entries.Count)."
    }

    $rootPrefix = $root.TrimEnd('\') + '\'
    $expectedPaths = [System.Collections.Generic.HashSet[string]]::new(
        [System.StringComparer]::OrdinalIgnoreCase)
    foreach ($entry in $entries) {
        $relativePath = [string]$entry.path
        if ([string]::IsNullOrWhiteSpace($relativePath) -or
            [System.IO.Path]::IsPathRooted($relativePath) -or
            $relativePath -match '(^|[\\/])\.\.([\\/]|$)' -or
            [string]::Equals($relativePath, 'release-manifest.json', [System.StringComparison]::OrdinalIgnoreCase)) {
            throw "Release Payload manifest contains an invalid path: $relativePath"
        }
        if (-not $expectedPaths.Add($relativePath.Replace('\', '/'))) {
            throw "Release Payload manifest contains a duplicate path: $relativePath"
        }

        $filePath = [System.IO.Path]::GetFullPath((Join-Path $root $relativePath))
        if (-not $filePath.StartsWith($rootPrefix, [System.StringComparison]::OrdinalIgnoreCase) -or
            -not (Test-Path -LiteralPath $filePath -PathType Leaf)) {
            throw "Release Payload is missing a manifest file: $relativePath"
        }
        $file = Get-Item -LiteralPath $filePath
        if ([long]$entry.bytes -ne $file.Length) {
            throw "Release Payload file size mismatch: $relativePath"
        }
        $actualHash = (Get-FileHash -LiteralPath $filePath -Algorithm SHA256).Hash.ToLowerInvariant()
        if (-not [string]::Equals($actualHash, [string]$entry.sha256, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw "Release Payload file fingerprint mismatch: $relativePath"
        }
    }

    $actualFiles = @(Get-ChildItem -LiteralPath $root -Recurse -File -Force)
    if ($actualFiles.Count -ne ($entries.Count + 1)) {
        throw "Release Payload contains files outside the manifest: expected $($entries.Count + 1), found $($actualFiles.Count)."
    }
    foreach ($file in $actualFiles) {
        $relativePath = $file.FullName.Substring($root.Length).TrimStart('\').Replace('\', '/')
        if ([string]::Equals($relativePath, 'release-manifest.json', [System.StringComparison]::OrdinalIgnoreCase)) {
            continue
        }
        if (-not $expectedPaths.Contains($relativePath)) {
            throw "Release Payload contains a file outside the manifest: $relativePath"
        }
    }

    if ($RequireCleanSourceMatch) {
        if ([string]::IsNullOrWhiteSpace($SourceRoot)) {
            throw 'SourceRoot is required when RequireCleanSourceMatch is enabled.'
        }
        $source = [System.IO.Path]::GetFullPath($SourceRoot)
        if (-not (Test-Path -LiteralPath (Join-Path $source '.git'))) {
            throw "Release source is not a Git working tree: $source"
        }
        if ($manifest.source.dirty -ne $false -or [string]$manifest.source.revision -notmatch '^[0-9a-f]{40}$') {
            throw 'Release Payload was not built from a clean, identified Git revision.'
        }
        $currentRevision = (& git -C $source rev-parse HEAD).Trim()
        if ($LASTEXITCODE -ne 0) {
            throw 'Unable to resolve the current Git revision.'
        }
        $currentChanges = @(& git -C $source status --porcelain=v1 --untracked-files=all)
        if ($LASTEXITCODE -ne 0) {
            throw 'Unable to inspect the current Git working tree.'
        }
        if ($currentChanges.Count -gt 0) {
            throw 'Current source is dirty; it cannot be proven identical to the Release Payload.'
        }
        if (-not [string]::Equals($currentRevision, [string]$manifest.source.revision, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw "Current source revision $currentRevision does not match Release Payload revision $($manifest.source.revision)."
        }
    }

    return $manifest
}
