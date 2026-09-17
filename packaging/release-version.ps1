function Resolve-ReleaseVersion {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [string]$SourceRoot,

        [AllowEmptyString()]
        [string]$RequestedVersion
    )

    $packagePath = Join-Path $SourceRoot 'package.json'
    $packageLockPath = Join-Path $SourceRoot 'package-lock.json'
    $sidecarPackagePath = Join-Path $SourceRoot 'packaging\sidecar\package.json'
    $sidecarLockPath = Join-Path $SourceRoot 'packaging\sidecar\package-lock.json'
    $desktopProjectPath = Join-Path $SourceRoot 'desktop\PromptStudio.Desktop\PromptStudio.Desktop.csproj'
    $installerPath = Join-Path $SourceRoot 'packaging\installer.iss'
    $readmePath = Join-Path $SourceRoot 'README.md'
    $package = Get-Content -LiteralPath $packagePath -Raw -Encoding UTF8 | ConvertFrom-Json
    $sidecarPackage = Get-Content -LiteralPath $sidecarPackagePath -Raw -Encoding UTF8 | ConvertFrom-Json
    $readNpmLock = {
        param([string]$Path)

        $lockText = Get-Content -LiteralPath $Path -Raw -Encoding UTF8
        # Windows PowerShell 5.1 rejects JSON objects with an empty property name,
        # while npm lockfiles intentionally use packages[""] for the root package.
        $lockJson = [regex]::Replace(
            $lockText,
            '"packages"\s*:\s*\{\s*""\s*:',
            '"packages":{"__ka_root__":',
            [System.Text.RegularExpressions.RegexOptions]::CultureInvariant
        )
        return $lockJson | ConvertFrom-Json
    }
    $packageLock = & $readNpmLock $packageLockPath
    $sidecarLock = & $readNpmLock $sidecarLockPath
    $packageLockRoot = $packageLock.packages.__ka_root__
    $sidecarLockRoot = $sidecarLock.packages.__ka_root__
    $packageVersion = [string]$package.version
    $packageLockVersion = [string]$packageLock.version
    $packageLockRootVersion = [string]$packageLockRoot.version
    $sidecarVersion = [string]$sidecarPackage.version
    $sidecarLockVersion = [string]$sidecarLock.version
    $sidecarLockRootVersion = [string]$sidecarLockRoot.version
    $packageCodexSdkVersion = [string]$package.dependencies.'@openai/codex-sdk'
    $sidecarCodexSdkVersion = [string]$sidecarPackage.dependencies.'@openai/codex-sdk'
    $sidecarLockCodexSdkVersion = [string]$sidecarLockRoot.dependencies.'@openai/codex-sdk'
    if ([string]::IsNullOrWhiteSpace($packageVersion)) {
        throw "Root package.json does not declare a version: $packagePath"
    }
    if ($packageVersion -notmatch '^\d+\.\d+\.\d+$') {
        throw "Release version must use numeric X.Y.Z format: $packageVersion"
    }
    if ([string]::IsNullOrWhiteSpace($sidecarVersion)) {
        throw "Sidecar package.json does not declare a version: $sidecarPackagePath"
    }
    if ([string]::IsNullOrWhiteSpace($packageCodexSdkVersion) -or
        [string]::IsNullOrWhiteSpace($sidecarCodexSdkVersion) -or
        -not [string]::Equals($packageCodexSdkVersion, $sidecarCodexSdkVersion, [System.StringComparison]::Ordinal)) {
        throw "Codex SDK version mismatch: package.json=$packageCodexSdkVersion, sidecar package.json=$sidecarCodexSdkVersion"
    }
    if ([string]::IsNullOrWhiteSpace($sidecarLockCodexSdkVersion) -or
        -not [string]::Equals($sidecarCodexSdkVersion, $sidecarLockCodexSdkVersion, [System.StringComparison]::Ordinal)) {
        throw "Codex SDK lockfile mismatch: sidecar package.json=$sidecarCodexSdkVersion, package-lock root=$sidecarLockCodexSdkVersion"
    }

    [xml]$desktopProject = Get-Content -LiteralPath $desktopProjectPath -Raw -Encoding UTF8
    $readDesktopVersion = {
        param([string]$ElementName)

        $values = @(
            $desktopProject.SelectNodes("/Project/PropertyGroup/$ElementName") |
                ForEach-Object { $_.InnerText.Trim() } |
                Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
        )
        if ($values.Count -ne 1) {
            throw "Desktop project must declare exactly one <$ElementName>: $desktopProjectPath"
        }
        return [string]$values[0]
    }
    $desktopVersion = & $readDesktopVersion 'Version'
    $desktopAssemblyVersion = & $readDesktopVersion 'AssemblyVersion'
    $desktopFileVersion = & $readDesktopVersion 'FileVersion'
    $expectedDesktopBinaryVersion = "$packageVersion.0"

    $installerText = Get-Content -LiteralPath $installerPath -Raw -Encoding UTF8
    $installerVersionMatch = [regex]::Match(
        $installerText,
        '^\s*#define MyAppVersion "(?<version>\d+\.\d+\.\d+)"',
        [System.Text.RegularExpressions.RegexOptions]::Multiline
    )
    if (-not $installerVersionMatch.Success) {
        throw "installer.iss must declare the default MyAppVersion: $installerPath"
    }
    $installerVersion = $installerVersionMatch.Groups['version'].Value

    $readmeText = Get-Content -LiteralPath $readmePath -Raw -Encoding UTF8
    # Keep the script source ASCII-safe for Windows PowerShell 5.1, which may
    # decode BOM-less UTF-8 scripts through the active system code page.
    $readmeVersionMatch = [regex]::Match(
        $readmeText,
        '^\u5F53\u524D\u7248\u672C\uFF1A`(?<version>\d+\.\d+\.\d+)`',
        [System.Text.RegularExpressions.RegexOptions]::Multiline
    )
    if (-not $readmeVersionMatch.Success) {
        throw "README.md must declare the current version: $readmePath"
    }
    $readmeVersion = $readmeVersionMatch.Groups['version'].Value
    if (-not [string]::Equals($packageVersion, $packageLockVersion, [System.StringComparison]::Ordinal) -or
        -not [string]::Equals($packageVersion, $packageLockRootVersion, [System.StringComparison]::Ordinal)) {
        throw "Root lockfile version mismatch: package.json=$packageVersion, package-lock.json=$packageLockVersion, package-lock root=$packageLockRootVersion"
    }
    if (-not [string]::Equals($packageVersion, $desktopVersion, [System.StringComparison]::Ordinal) -or
        -not [string]::Equals($expectedDesktopBinaryVersion, $desktopAssemblyVersion, [System.StringComparison]::Ordinal) -or
        -not [string]::Equals($expectedDesktopBinaryVersion, $desktopFileVersion, [System.StringComparison]::Ordinal) -or
        -not [string]::Equals($packageVersion, $sidecarVersion, [System.StringComparison]::Ordinal) -or
        -not [string]::Equals($packageVersion, $installerVersion, [System.StringComparison]::Ordinal) -or
        -not [string]::Equals($packageVersion, $readmeVersion, [System.StringComparison]::Ordinal)) {
        throw "Release version mismatch: package.json=$packageVersion, sidecar package.json=$sidecarVersion, desktop Version=$desktopVersion, desktop AssemblyVersion=$desktopAssemblyVersion, desktop FileVersion=$desktopFileVersion, installer.iss=$installerVersion, README.md=$readmeVersion"
    }
    if (-not [string]::Equals($sidecarVersion, $sidecarLockVersion, [System.StringComparison]::Ordinal) -or
        -not [string]::Equals($sidecarVersion, $sidecarLockRootVersion, [System.StringComparison]::Ordinal)) {
        throw "Sidecar lockfile version mismatch: package.json=$sidecarVersion, package-lock.json=$sidecarLockVersion, package-lock root=$sidecarLockRootVersion"
    }

    if ([string]::IsNullOrWhiteSpace($RequestedVersion)) {
        return $packageVersion
    }
    if (-not [string]::Equals($RequestedVersion, $packageVersion, [System.StringComparison]::Ordinal)) {
        throw "Requested release version $RequestedVersion does not match package.json, sidecar package.json, and the desktop project ($packageVersion)."
    }
    return $RequestedVersion
}
