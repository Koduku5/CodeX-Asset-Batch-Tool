function Resolve-ReleaseVersion {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [string]$SourceRoot,

        [AllowEmptyString()]
        [string]$RequestedVersion
    )

    $packagePath = Join-Path $SourceRoot 'package.json'
    $desktopProjectPath = Join-Path $SourceRoot 'desktop\PromptStudio.Desktop\PromptStudio.Desktop.csproj'
    $package = Get-Content -LiteralPath $packagePath -Raw -Encoding UTF8 | ConvertFrom-Json
    $packageVersion = [string]$package.version
    if ([string]::IsNullOrWhiteSpace($packageVersion)) {
        throw "Root package.json does not declare a version: $packagePath"
    }
    if ($packageVersion -notmatch '^\d+\.\d+\.\d+$') {
        throw "Release version must use numeric X.Y.Z format: $packageVersion"
    }

    [xml]$desktopProject = Get-Content -LiteralPath $desktopProjectPath -Raw -Encoding UTF8
    $desktopVersions = @(
        $desktopProject.SelectNodes('/Project/PropertyGroup/Version') |
            ForEach-Object { $_.InnerText.Trim() } |
            Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
    )
    if ($desktopVersions.Count -ne 1) {
        throw "Desktop project must declare exactly one <Version>: $desktopProjectPath"
    }
    $desktopVersion = [string]$desktopVersions[0]
    if (-not [string]::Equals($packageVersion, $desktopVersion, [System.StringComparison]::Ordinal)) {
        throw "Release version mismatch: package.json=$packageVersion, desktop project=$desktopVersion"
    }

    if ([string]::IsNullOrWhiteSpace($RequestedVersion)) {
        return $packageVersion
    }
    if (-not [string]::Equals($RequestedVersion, $packageVersion, [System.StringComparison]::Ordinal)) {
        throw "Requested release version $RequestedVersion does not match package.json and the desktop project ($packageVersion)."
    }
    return $RequestedVersion
}
