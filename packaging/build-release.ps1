[CmdletBinding()]
param(
    [string]$Version,
    [string]$OutputRoot,
    [string]$NodeRuntimeRoot,
    [string]$PythonRuntimeRoot,
    [string]$NodeModulesRoot,
    [switch]$Offline,
    [switch]$AllowDirty
)

$ErrorActionPreference = 'Stop'
$sourceRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$artifactsRoot = [System.IO.Path]::GetFullPath((Join-Path $sourceRoot 'artifacts'))
. (Join-Path $PSScriptRoot 'release-version.ps1')
$Version = Resolve-ReleaseVersion -SourceRoot $sourceRoot -RequestedVersion $Version
if ($Version -notmatch '^\d+\.\d+\.\d+$') {
    throw "Release version must use numeric X.Y.Z format so the desktop assembly version is deterministic: $Version"
}
$desktopBinaryVersion = "$Version.0"
if ([string]::IsNullOrWhiteSpace($OutputRoot)) {
    $OutputRoot = Join-Path $artifactsRoot 'release\KA-Asset-Batch'
}
$finalReleaseRoot = [System.IO.Path]::GetFullPath($OutputRoot)
$requiredPrefix = $artifactsRoot.TrimEnd('\') + '\'
if (-not $finalReleaseRoot.StartsWith($requiredPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Release directory must stay under $artifactsRoot; received $finalReleaseRoot"
}

if ([string]::IsNullOrWhiteSpace($NodeRuntimeRoot)) { $NodeRuntimeRoot = $env:KA_RELEASE_NODE_RUNTIME_ROOT }
if ([string]::IsNullOrWhiteSpace($PythonRuntimeRoot)) { $PythonRuntimeRoot = $env:KA_RELEASE_PYTHON_RUNTIME_ROOT }
if ([string]::IsNullOrWhiteSpace($NodeModulesRoot)) { $NodeModulesRoot = $env:KA_RELEASE_NODE_MODULES_ROOT }
if ([string]::IsNullOrWhiteSpace($NodeRuntimeRoot)) {
    throw 'A complete Node.js runtime root is required. Pass -NodeRuntimeRoot or set KA_RELEASE_NODE_RUNTIME_ROOT; the release build will not depend on PATH.'
}
if ([string]::IsNullOrWhiteSpace($PythonRuntimeRoot)) {
    throw 'A complete Python runtime root is required. Pass -PythonRuntimeRoot or set KA_RELEASE_PYTHON_RUNTIME_ROOT; the release build will not depend on PATH or a Codex cache.'
}
if ([string]::IsNullOrWhiteSpace($NodeModulesRoot)) {
    throw 'A production node_modules root is required. Pass -NodeModulesRoot or set KA_RELEASE_NODE_MODULES_ROOT; it must contain @oai/artifact-tool and its dependencies.'
}
$nodeRuntimeInputRoot = [System.IO.Path]::GetFullPath($NodeRuntimeRoot)
$pythonSourceRoot = [System.IO.Path]::GetFullPath($PythonRuntimeRoot)
$nodeModulesSourceRoot = [System.IO.Path]::GetFullPath($NodeModulesRoot)
$nodeSourceRoot = @(
    $nodeRuntimeInputRoot
    (Join-Path $nodeRuntimeInputRoot 'bin')
) | Where-Object {
    Test-Path -LiteralPath (Join-Path $_ 'node.exe') -PathType Leaf
} | Select-Object -First 1
if (-not $nodeSourceRoot) {
    throw "Node.js runtime root is missing node.exe (accepted locations: node.exe or bin\\node.exe): $nodeRuntimeInputRoot"
}
$nodeSourceExe = Join-Path $nodeSourceRoot 'node.exe'
$pythonSourceExe = Join-Path $pythonSourceRoot 'python.exe'
$artifactToolSource = Join-Path $nodeModulesSourceRoot '@oai\artifact-tool\package.json'
if (-not (Test-Path -LiteralPath $pythonSourceExe -PathType Leaf)) {
    throw "Python runtime root is missing python.exe: $pythonSourceRoot"
}
if (-not (Test-Path -LiteralPath $artifactToolSource -PathType Leaf)) {
    throw "Node module root is missing @oai/artifact-tool: $nodeModulesSourceRoot"
}

$updateConfigSource = Join-Path $PSScriptRoot 'update-config.json'
$updateConfig = Get-Content -LiteralPath $updateConfigSource -Raw -Encoding UTF8 | ConvertFrom-Json
$expectedUpdateProvider = 'gitea'
$expectedUpdateBaseUrl = 'https://git.dopamine.video'
$expectedUpdateOwner = 'vault'
$expectedUpdateRepository = 'koduku5'
$expectedUpdateFields = @('baseUrl', 'enabled', 'owner', 'provider', 'repository', 'schemaVersion')
$actualUpdateFields = @($updateConfig.PSObject.Properties.Name | Sort-Object)
if (Compare-Object -ReferenceObject $expectedUpdateFields -DifferenceObject $actualUpdateFields) {
    throw 'Update configuration must contain exactly schemaVersion, enabled, provider, baseUrl, owner, and repository.'
}
if ($updateConfig.schemaVersion -ne 2) {
    throw "Unsupported update configuration schema version: $($updateConfig.schemaVersion)"
}
if ($updateConfig.enabled -isnot [bool]) {
    throw 'Update configuration enabled must be a boolean.'
}
if (-not $updateConfig.enabled) {
    throw 'Release builds must keep update checking enabled.'
}
if (-not [string]::Equals([string]$updateConfig.provider, $expectedUpdateProvider, [System.StringComparison]::Ordinal) -or
    -not [string]::Equals([string]$updateConfig.baseUrl, $expectedUpdateBaseUrl, [System.StringComparison]::Ordinal) -or
    [string]::IsNullOrWhiteSpace([string]$updateConfig.owner) -or
    [string]::IsNullOrWhiteSpace([string]$updateConfig.repository)) {
    throw 'Update configuration must declare the expected Gitea provider, base URL, owner, and repository.'
}
if (-not [string]::Equals([string]$updateConfig.owner, $expectedUpdateOwner, [System.StringComparison]::Ordinal) -or
    -not [string]::Equals([string]$updateConfig.repository, $expectedUpdateRepository, [System.StringComparison]::Ordinal)) {
    throw "Release update source must be $expectedUpdateBaseUrl/$expectedUpdateOwner/$expectedUpdateRepository."
}

$runtimeContractSource = Join-Path $PSScriptRoot 'runtime-contract.json'
$runtimeContract = Get-Content -LiteralPath $runtimeContractSource -Raw -Encoding UTF8 | ConvertFrom-Json
if ($runtimeContract.version -ne 1) { throw "Unsupported runtime contract version: $($runtimeContract.version)" }
$requiredPythonPackages = @($runtimeContract.requirements.pythonPackages | ForEach-Object { [string]$_ })
$nodeMinimumVersion = [version]("{0}.0" -f [int]$runtimeContract.requirements.nodeMinimumMajor)
$pythonMinimumVersion = [version]([string]$runtimeContract.requirements.pythonMinimum)

$sourceRevision = $null
$sourceDirty = $null
if (Test-Path -LiteralPath (Join-Path $sourceRoot '.git')) {
    $sourceRevision = (& git -C $sourceRoot rev-parse HEAD).Trim()
    if ($LASTEXITCODE -ne 0 -or $sourceRevision -notmatch '^[0-9a-f]{40}$') {
        throw 'Unable to resolve the Git revision for the release source.'
    }
    $sourceDirty = @(& git -C $sourceRoot status --porcelain=v1 --untracked-files=all).Count -gt 0
    if ($LASTEXITCODE -ne 0) { throw 'Unable to inspect the Git working tree for the release source.' }
    if ($sourceDirty -and -not $AllowDirty) {
        throw 'Release builds require a clean Git working tree. Commit the verified source, or pass -AllowDirty only for a non-published diagnostic build.'
    }
}

$nodeVersionText = (& $nodeSourceExe --version).Trim()
if ($LASTEXITCODE -ne 0 -or [version]$nodeVersionText.TrimStart('v') -lt $nodeMinimumVersion) {
    throw "Node.js runtime input failed the runtime contract: $nodeVersionText"
}
$pythonVersionText = (& $pythonSourceExe -c 'import sys; print(sys.version.split()[0])').Trim()
if ($LASTEXITCODE -ne 0 -or [version]$pythonVersionText -lt $pythonMinimumVersion) {
    throw "Python runtime input failed the runtime contract: $pythonVersionText"
}
& $pythonSourceExe -I (Join-Path $sourceRoot 'tools\check-python-environment.py') --production-only
if ($LASTEXITCODE -ne 0) {
    throw "Python runtime input packages do not match the runtime contract: $($requiredPythonPackages -join ', ')"
}
$nodeModulesParent = Split-Path -Parent $nodeModulesSourceRoot
& $nodeSourceExe -e 'require.resolve(process.argv[1], { paths: [process.argv[2]] })' '@oai/artifact-tool' $nodeModulesParent
if ($LASTEXITCODE -ne 0) { throw 'Node module input cannot resolve @oai/artifact-tool and its dependencies.' }

$releaseRoot = Join-Path $artifactsRoot ('.release-staging-' + [guid]::NewGuid().ToString('N'))
$releaseCommitted = $false
New-Item -ItemType Directory -Path $releaseRoot -Force | Out-Null

try {
$desktopProject = Join-Path $sourceRoot 'desktop\PromptStudio.Desktop\PromptStudio.Desktop.csproj'
if ($Offline) {
    $dotnetRestoreArgs = @(
        'restore', $desktopProject,
        '-r', 'win-x64',
        '--ignore-failed-sources',
        '-p:NuGetAudit=false'
    )
    & dotnet @dotnetRestoreArgs
    if ($LASTEXITCODE -ne 0) { throw "offline dotnet restore failed with exit code $LASTEXITCODE" }
}
$dotnetPublishArgs = @(
    'publish', $desktopProject,
    '-c', 'Release',
    '-r', 'win-x64',
    '--self-contained', 'true',
    "-p:Version=$Version",
    "-p:AssemblyVersion=$desktopBinaryVersion",
    "-p:FileVersion=$desktopBinaryVersion",
    "-p:PublishDir=$releaseRoot\"
)
if ($Offline) {
    $dotnetPublishArgs += @('--no-restore', '-p:NuGetAudit=false')
}
& dotnet @dotnetPublishArgs
if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed with exit code $LASTEXITCODE" }

$sidecarRoot = Join-Path $releaseRoot 'sidecar'
$sidecarManifestRoot = Join-Path $sourceRoot 'packaging\sidecar'
Copy-Item -LiteralPath (Join-Path $sidecarManifestRoot 'package.json') -Destination (Join-Path $sidecarRoot 'package.json') -Force
Copy-Item -LiteralPath (Join-Path $sidecarManifestRoot 'package-lock.json') -Destination (Join-Path $sidecarRoot 'package-lock.json') -Force
$sidecarModules = Join-Path $sidecarRoot 'node_modules'
if (Test-Path -LiteralPath $sidecarModules) {
    Remove-Item -LiteralPath $sidecarModules -Recurse -Force
}
$npmCiArgs = @('ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', $sidecarRoot)
if ($Offline) { $npmCiArgs += '--offline' }
& npm.cmd @npmCiArgs
if ($LASTEXITCODE -ne 0) { throw "sidecar production dependency install failed with exit code $LASTEXITCODE" }

$nodeRoot = Join-Path $releaseRoot 'runtime\node'
New-Item -ItemType Directory -Path $nodeRoot -Force | Out-Null
Get-ChildItem -LiteralPath $nodeSourceRoot -Force |
    Where-Object { $_.Name -ine 'node_modules' } |
    ForEach-Object {
        Copy-Item -LiteralPath $_.FullName -Destination $nodeRoot -Recurse -Force
    }
$pythonRoot = Join-Path $releaseRoot 'runtime\python'
Copy-Item -LiteralPath $pythonSourceRoot -Destination $pythonRoot -Recurse -Force
$runtimeNodeModules = Join-Path $nodeRoot 'node_modules'
Copy-Item -LiteralPath $nodeModulesSourceRoot -Destination $runtimeNodeModules -Recurse -Force
if (Test-Path -LiteralPath (Join-Path $runtimeNodeModules 'node_modules')) {
    throw 'Packaged Node modules root must not contain a duplicate top-level node_modules directory.'
}

$runtimeContractTarget = Join-Path $releaseRoot 'runtime\runtime-contract.json'
Copy-Item -LiteralPath $runtimeContractSource -Destination $runtimeContractTarget -Force
$nodeVersionText = (& (Join-Path $nodeRoot 'node.exe') --version).Trim()
if ($LASTEXITCODE -ne 0 -or [version]$nodeVersionText.TrimStart('v') -lt $nodeMinimumVersion) {
    throw "Bundled Node.js failed the runtime contract: $nodeVersionText"
}
$pythonVersionText = (& (Join-Path $pythonRoot 'python.exe') -c 'import sys; print(sys.version.split()[0])').Trim()
if ($LASTEXITCODE -ne 0 -or [version]$pythonVersionText -lt $pythonMinimumVersion) {
    throw "Bundled Python failed the runtime contract: $pythonVersionText"
}
& (Join-Path $pythonRoot 'python.exe') -I (Join-Path $sourceRoot 'tools\check-python-environment.py') --production-only | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Bundled Python packages do not match the production-only runtime contract: $($requiredPythonPackages -join ', ')" }
& (Join-Path $nodeRoot 'node.exe') -e 'require.resolve(process.argv[1], { paths: [process.argv[2]] })' '@oai/artifact-tool' $nodeRoot
if ($LASTEXITCODE -ne 0) { throw 'Bundled node_modules cannot resolve @oai/artifact-tool.' }

$runtimeManifest = [ordered]@{
    version = 1
    node = [ordered]@{ executable = 'runtime/node/node.exe'; version = $nodeVersionText }
    python = [ordered]@{ executable = 'runtime/python/python.exe'; version = $pythonVersionText }
    nodeModules = [ordered]@{ root = 'runtime/node/node_modules'; required = @('@oai/artifact-tool') }
    environment = $runtimeContract.environment
}
$runtimeManifest | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $releaseRoot 'runtime\runtime-manifest.json') -Encoding UTF8

Get-ChildItem -LiteralPath $releaseRoot -Recurse -File |
    Where-Object { $_.Extension -in @('.pdb', '.xml') } |
    Remove-Item -Force
Copy-Item -LiteralPath (Join-Path $sourceRoot 'README.md') -Destination (Join-Path $releaseRoot 'README.md') -Force
Copy-Item -LiteralPath (Join-Path $sourceRoot 'THIRD_PARTY_NOTICES.md') -Destination (Join-Path $releaseRoot 'THIRD_PARTY_NOTICES.md') -Force
Copy-Item -LiteralPath $updateConfigSource -Destination (Join-Path $releaseRoot 'update-config.json') -Force

$forbidden = @('workspace', '.local', 'tests')
foreach ($name in $forbidden) {
    if (Test-Path -LiteralPath (Join-Path $releaseRoot $name)) {
        throw "Release directory must not contain $name"
    }
}

$files = Get-ChildItem -LiteralPath $releaseRoot -Recurse -File -Force | Sort-Object FullName
$requiredFiles = @(
    'KA.PromptStudio.exe',
    'runtime\node\node.exe',
    'runtime\python\python.exe',
    'runtime\node\node_modules\@oai\artifact-tool\package.json',
    'runtime\runtime-contract.json',
    'runtime\runtime-manifest.json',
    'update-config.json',
    'sidecar\src\server\desktop-entry.mjs',
    'sidecar\src\server\gallery-service.mjs',
    'sidecar\src\server\gallery-revision-service.mjs',
    'sidecar\src\server\gallery-revision-supervisor.mjs',
    'sidecar\src\server\gallery-revision-handoff.mjs',
    'sidecar\src\server\gallery\blob-store.mjs',
    'sidecar\src\server\gallery\gallery-index.mjs',
    'sidecar\src\server\gallery\index-cache.mjs',
    'sidecar\src\server\gallery\list-contracts.mjs',
    'sidecar\src\server\gallery\thumbnail-store.mjs',
    'sidecar\src\server\routes\api\gallery-api-routes.mjs',
    'sidecar\src\server\codex-agent\asset-engine-resolver-client.mjs',
    'sidecar\src\server\codex-agent\asset-engine-version.mjs',
    'sidecar\engine\scripts\lib\api_batch\gallery_receipt.py',
    'sidecar\engine\scripts\lib\image-job\gallery-receipt.mjs',
    'sidecar\engine\scripts\lib\image-job\pooled-worker.mjs',
    'sidecar\engine\scripts\lib\image-job\pooled-worker-settlement.mjs',
    'sidecar\engine\scripts\lib\imagegen-prompt-evidence.mjs',
    'sidecar\engine\scripts\lib\image-revision\blob-store.mjs',
    'sidecar\engine\scripts\lib\image-revision\pooled-worker.mjs',
    'sidecar\engine\scripts\lib\image-revision\queue-contracts.mjs',
    'sidecar\engine\scripts\pipeline\imagegen_worker.mjs',
    'sidecar\engine\scripts\pipeline\record_imagegen_prompt_evidence.mjs',
    'sidecar\engine\scripts\pipeline\asset_engine.py',
    'sidecar\engine\asset_evidence_compiler\project_pipeline.py',
    'sidecar\engine\asset_evidence_compiler\formal_publisher.py',
    'sidecar\engine\asset_evidence_compiler\schema.sql',
    'sidecar\engine\asset_evidence_compiler\semantic_schema.sql',
    'sidecar\engine\asset_evidence_compiler\clause_evidence.py',
    'sidecar\engine\asset_evidence_compiler\disjoint_set.py',
    'sidecar\engine\asset_evidence_compiler\schema_cache.py',
    'sidecar\engine\asset_evidence_compiler\semantic_contract.py',
    'sidecar\engine\asset_evidence_compiler\semantic_resolver.py',
    'sidecar\engine\asset_evidence_compiler\stage_repository.py',
    'sidecar\engine\asset_evidence_compiler\observation_delta_v3.py',
    'sidecar\engine\asset_evidence_compiler\observation_delta_v3_prompt.py',
    'sidecar\engine\asset_evidence_compiler\observation_receipt_builder.py',
    'sidecar\engine\asset_evidence_compiler\observation-delta-v3-receipt.schema.json',
    'sidecar\engine\asset_evidence_compiler\observation-expanded-receipt.schema.json',
    'sidecar\skills\.agents\skills\ka-episode-asset-analysis\SKILL.md',
    'sidecar\skills\.agents\skills\ka-episode-asset-analysis\agents\openai.yaml',
    'sidecar\skills\.agents\skills\ka-episode-asset-analysis\references\characters-extras.md',
    'sidecar\skills\.agents\skills\ka-episode-asset-analysis\references\creatures.md',
    'sidecar\skills\.agents\skills\ka-episode-asset-analysis\references\scenes.md',
    'sidecar\skills\.agents\skills\ka-episode-asset-analysis\references\props.md',
    'sidecar\skills\.agents\skills\ka-episode-asset-analysis\references\compiler-observation-contract.md',
    'sidecar\skills\.agents\skills\ka-episode-asset-analysis\references\observation-category-ontology.md',
    'sidecar\skills\.agents\skills\ka-episode-asset-analysis\references\observation-mode.md',
    'sidecar\skills\.agents\skills\ka-world-overview-synthesis\SKILL.md',
    'sidecar\skills\.agents\skills\ka-world-overview-synthesis\agents\openai.yaml',
    'sidecar\skills\.agents\skills\ka-asset-visual-specs\SKILL.md',
    'sidecar\skills\.agents\skills\ka-asset-visual-specs\agents\openai.yaml',
    'sidecar\skills\.agents\skills\ka-asset-visual-specs\references\characters.md',
    'sidecar\skills\.agents\skills\ka-asset-visual-specs\references\creatures.md',
    'sidecar\skills\.agents\skills\ka-asset-visual-specs\references\extras-npcs.md',
    'sidecar\skills\.agents\skills\ka-asset-visual-specs\references\scenes.md',
    'sidecar\skills\.agents\skills\ka-asset-visual-specs\references\props.md',
    'sidecar\skills\.agents\skills\ka-imagegen-orchestrator\SKILL.md',
    'sidecar\skills\.agents\skills\ka-imagegen-orchestrator\agents\openai.yaml',
    'sidecar\skills\.agents\skills\ka-imagegen-orchestrator\references\ticket-contract.md',
    'sidecar\skills\.agents\skills\ka-imagegen-orchestrator\references\supervisor.md',
    'sidecar\skills\.agents\skills\ka-imagegen-orchestrator\references\worker.md',
    'sidecar\skills\.agents\skills\ka-imagegen-orchestrator\references\gallery-worker.md',
    'sidecar\skills\.agents\skills\ka-imagegen-orchestrator\scripts\invoke-worker.ps1',
    'sidecar\skills\.agents\skills\ka-imagegen-orchestrator\scripts\ticket-contract.psm1',
    'sidecar\skills\.agents\skills\ka-imagegen-orchestrator\scripts\validate-ticket.ps1',
    'sidecar\skills\registry.json',
    'sidecar\dist\renderer\index.html',
    'sidecar\node_modules\@openai\codex-sdk\package.json',
    'sidecar\node_modules\@openai\codex\bin\codex.js',
    'sidecar\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\codex-package.json',
    'sidecar\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\bin\codex.exe'
)
foreach ($relativePath in $requiredFiles) {
    if (-not (Test-Path -LiteralPath (Join-Path $releaseRoot $relativePath) -PathType Leaf)) {
        throw "Release directory is missing required file: $relativePath"
    }
}
$forbiddenLegacyClaimEntrypoints = @(
    'sidecar\engine\scripts\pipeline\get_next_image_job.mjs',
    'sidecar\engine\scripts\pipeline\update_image_progress.mjs',
    'sidecar\engine\scripts\pipeline\get_next_image_revision_job.mjs',
    'sidecar\engine\scripts\pipeline\update_image_revision_progress.mjs'
)
foreach ($relativePath in $forbiddenLegacyClaimEntrypoints) {
    if (Test-Path -LiteralPath (Join-Path $releaseRoot $relativePath)) {
        throw "Release directory contains a legacy claim entrypoint that bypasses the global scheduler: $relativePath"
    }
}
$releaseNode = Join-Path $nodeRoot 'node.exe'
Push-Location $sidecarRoot
try {
    & $releaseNode --input-type=module -e 'await import(process.argv[1])' './src/server/server-services.mjs'
    if ($LASTEXITCODE -ne 0) { throw 'Packaged sidecar cannot import server-services.mjs.' }
} finally {
    Pop-Location
}
$runtimeSmokeProfile = Join-Path $releaseRoot '.runtime-smoke-profile'
New-Item -ItemType Directory -Path $runtimeSmokeProfile -Force | Out-Null
$previousRuntimeSmokeEnvironment = @{
    KA_NODE_MODULES = $env:KA_NODE_MODULES
    CODEX_NODE_MODULES = $env:CODEX_NODE_MODULES
    NODE_PATH = $env:NODE_PATH
    USERPROFILE = $env:USERPROFILE
}
try {
    $env:KA_NODE_MODULES = Join-Path $nodeRoot 'node_modules'
    Remove-Item Env:CODEX_NODE_MODULES -ErrorAction SilentlyContinue
    Remove-Item Env:NODE_PATH -ErrorAction SilentlyContinue
    $env:USERPROFILE = $runtimeSmokeProfile
    & $releaseNode (Join-Path $sidecarRoot 'engine\scripts\commands\check_node_environment.mjs') (Join-Path $sidecarRoot 'engine')
    if ($LASTEXITCODE -ne 0) { throw 'Packaged external asset registration runtime smoke failed.' }
} finally {
    foreach ($name in $previousRuntimeSmokeEnvironment.Keys) {
        $value = $previousRuntimeSmokeEnvironment[$name]
        if ($null -eq $value) { Remove-Item "Env:$name" -ErrorAction SilentlyContinue }
        else { Set-Item "Env:$name" $value }
    }
    Remove-Item -LiteralPath $runtimeSmokeProfile -Recurse -Force -ErrorAction SilentlyContinue
}
$galleryPythonModule = Join-Path $sidecarRoot 'engine\scripts\lib\api_batch\gallery_receipt.py'
& (Join-Path $pythonRoot 'python.exe') -c 'import ast,sys; ast.parse(open(sys.argv[1],encoding=sys.argv[2]).read())' $galleryPythonModule 'utf-8'
if ($LASTEXITCODE -ne 0) { throw 'Packaged gallery_receipt.py failed syntax validation.' }
$galleryThumbnailModule = Join-Path $sidecarRoot 'src\server\gallery\thumbnail-store.mjs'
$thumbnailProbePng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
$previousGalleryPythonRuntime = $env:KA_PYTHON_RUNTIME
try {
    $env:KA_PYTHON_RUNTIME = Join-Path $pythonRoot 'python.exe'
    & $releaseNode --input-type=module -e 'const{pathToFileURL}=process.getBuiltinModule(process.argv[1]);const m=await import(pathToFileURL(process.argv[2]));const b=await m.generateThumbnailWithPillow(Buffer.from(process.argv[3],process.argv[4]));if(!Buffer.isBuffer(b)||b.length<32)process.exit(1)' 'node:url' $galleryThumbnailModule $thumbnailProbePng 'base64'
    if ($LASTEXITCODE -ne 0) { throw 'Packaged gallery thumbnail runtime smoke failed.' }
} finally {
    $env:KA_PYTHON_RUNTIME = $previousGalleryPythonRuntime
}
$skillRegistry = Join-Path $sidecarRoot 'skills\registry.json'
$episodeAssetSkill = Join-Path $sidecarRoot 'skills\.agents\skills\ka-episode-asset-analysis\SKILL.md'
$worldOverviewSkill = Join-Path $sidecarRoot 'skills\.agents\skills\ka-world-overview-synthesis\SKILL.md'
$assetVisualSpecSkill = Join-Path $sidecarRoot 'skills\.agents\skills\ka-asset-visual-specs\SKILL.md'
$imagegenOrchestratorSkill = Join-Path $sidecarRoot 'skills\.agents\skills\ka-imagegen-orchestrator\SKILL.md'
function Assert-PackagedSkillFingerprint {
    param([string]$SkillPath, [string]$SkillName, [string]$Entry, [string]$FailureMessage)
    & $releaseNode -e 'const fs=process.getBuiltinModule(process.argv[1]),c=process.getBuiltinModule(process.argv[2]);const r=JSON.parse(fs.readFileSync(process.argv[3],process.argv[5]));const s=fs.readFileSync(process.argv[4],process.argv[5]).replaceAll(String.fromCharCode(13,10),String.fromCharCode(10));const x=r.skills[process.argv[6]];if(!x||!Number.isSafeInteger(x.revision)||x.revision<1||x.entry!==process.argv[9]||c.createHash(process.argv[7]).update(s).digest(process.argv[8])!==x.sha256)process.exit(1)' 'node:fs' 'node:crypto' $skillRegistry $SkillPath 'utf8' $SkillName 'sha256' 'hex' $Entry
    if ($LASTEXITCODE -ne 0) { throw $FailureMessage }
}
Assert-PackagedSkillFingerprint $episodeAssetSkill 'ka-episode-asset-analysis' '.agents/skills/ka-episode-asset-analysis/SKILL.md' 'Packaged native ka-episode-asset-analysis Skill fingerprint is invalid.'
Assert-PackagedSkillFingerprint $worldOverviewSkill 'ka-world-overview-synthesis' '.agents/skills/ka-world-overview-synthesis/SKILL.md' 'Packaged native ka-world-overview-synthesis Skill fingerprint is invalid.'
Assert-PackagedSkillFingerprint $assetVisualSpecSkill 'ka-asset-visual-specs' '.agents/skills/ka-asset-visual-specs/SKILL.md' 'Packaged native ka-asset-visual-specs Skill fingerprint is invalid.'
Assert-PackagedSkillFingerprint $imagegenOrchestratorSkill 'ka-imagegen-orchestrator' '.agents/skills/ka-imagegen-orchestrator/SKILL.md' 'Packaged native ka-imagegen-orchestrator Skill fingerprint is invalid.'
if ($sourceRevision -and -not $AllowDirty) {
    $finalSourceRevision = (& git -C $sourceRoot rev-parse HEAD).Trim()
    if ($LASTEXITCODE -ne 0) { throw 'Unable to re-check the Git revision after the release build.' }
    $finalSourceChanges = @(& git -C $sourceRoot status --porcelain=v1 --untracked-files=all)
    if ($LASTEXITCODE -ne 0) { throw 'Unable to re-check the Git working tree after the release build.' }
    if ($finalSourceRevision -ne $sourceRevision -or $finalSourceChanges.Count -gt 0) {
        throw 'Release source changed during the build; the staged Payload has been discarded.'
    }
}
if ($files.Count -lt 100) {
    throw "Release file count is unexpectedly low: $($files.Count)"
}
$manifestFiles = foreach ($file in $files) {
    [ordered]@{
        path = $file.FullName.Substring($releaseRoot.Length).TrimStart('\') -replace '\\', '/'
        bytes = $file.Length
        sha256 = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    }
}
$manifest = [ordered]@{
    product = 'KA Asset Batch'
    version = $Version
    target = 'win-x64'
    builtAtUtc = [DateTime]::UtcNow.ToString('o')
    source = [ordered]@{
        revision = $sourceRevision
        dirty = $sourceDirty
    }
    fileCount = $manifestFiles.Count
    files = $manifestFiles
}
$manifest | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $releaseRoot 'release-manifest.json') -Encoding UTF8

$finalReleaseParent = Split-Path -Parent $finalReleaseRoot
New-Item -ItemType Directory -Path $finalReleaseParent -Force | Out-Null
$previousReleaseRoot = Join-Path $artifactsRoot ('.release-previous-' + [guid]::NewGuid().ToString('N'))
if (Test-Path -LiteralPath $finalReleaseRoot) {
    [System.IO.Directory]::Move($finalReleaseRoot, $previousReleaseRoot)
}
try {
    [System.IO.Directory]::Move($releaseRoot, $finalReleaseRoot)
    $releaseCommitted = $true
    if (Test-Path -LiteralPath $previousReleaseRoot) {
        Remove-Item -LiteralPath $previousReleaseRoot -Recurse -Force
    }
} catch {
    if (-not (Test-Path -LiteralPath $finalReleaseRoot) -and (Test-Path -LiteralPath $previousReleaseRoot)) {
        [System.IO.Directory]::Move($previousReleaseRoot, $finalReleaseRoot)
    }
    throw
}
} finally {
    if (-not $releaseCommitted -and (Test-Path -LiteralPath $releaseRoot)) {
        Remove-Item -LiteralPath $releaseRoot -Recurse -Force
    }
}

Write-Host "RELEASE_READY=$finalReleaseRoot"
Write-Host "RELEASE_FILES=$($manifestFiles.Count)"
Write-Host "RELEASE_BYTES=$((Get-ChildItem -LiteralPath $finalReleaseRoot -Recurse -File | Measure-Object Length -Sum).Sum)"
