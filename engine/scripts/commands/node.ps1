[CmdletBinding(PositionalBinding=$false)]
param(
  [string]$ProjectRoot = '',
  [Parameter(ValueFromRemainingArguments=$true)]
  [string[]]$RuntimeArguments = @()
)

$ErrorActionPreference = 'Stop'
$runtimeArguments = @($RuntimeArguments)
$utf8 = [Text.UTF8Encoding]::new($false)
$OutputEncoding = $utf8
try { [Console]::InputEncoding = $utf8 } catch {}
try { [Console]::OutputEncoding = $utf8 } catch {}
chcp.com 65001 | Out-Null

$runtimeExe = $null
$bundledModules = $null
if ($env:KA_NODE_RUNTIME) {
  $configuredRuntime = [string]$env:KA_NODE_RUNTIME
  $configuredModules = [string]$env:KA_NODE_MODULES
  if (-not [IO.Path]::IsPathRooted($configuredRuntime) -or -not (Test-Path -LiteralPath $configuredRuntime -PathType Leaf)) {
    [Console]::Error.WriteLine("[ERROR] KA_NODE_RUNTIME must point to an existing absolute node.exe: $configuredRuntime")
    exit 9009
  }
  if (-not [IO.Path]::IsPathRooted($configuredModules) -or -not (Test-Path -LiteralPath (Join-Path $configuredModules '@oai\artifact-tool\package.json') -PathType Leaf)) {
    [Console]::Error.WriteLine("[ERROR] KA_NODE_MODULES must point to an absolute node_modules directory containing @oai/artifact-tool: $configuredModules")
    exit 9009
  }
  $runtimeExe = [IO.Path]::GetFullPath($configuredRuntime)
  $bundledModules = [IO.Path]::GetFullPath($configuredModules)
} elseif ($env:USERPROFILE) {
  $bundledRoot = [IO.Path]::Combine($env:USERPROFILE, '.cache\codex-runtimes\codex-primary-runtime\dependencies\node')
  $bundledExe = [IO.Path]::Combine($bundledRoot, 'bin\node.exe')
  if (Test-Path -LiteralPath $bundledExe -PathType Leaf) {
    $runtimeExe = $bundledExe
    $bundledModules = [IO.Path]::Combine($bundledRoot, 'node_modules')
  }
}

if (-not $runtimeExe) {
  $command = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($command) { $runtimeExe = $command.Source }
}

if (-not $runtimeExe) {
  [Console]::Error.WriteLine('[ERROR] Node.js was not found. Install Node.js 18+ or run this Skill inside Codex Desktop.')
  exit 9009
}

$previousModules = [Environment]::GetEnvironmentVariable('CODEX_NODE_MODULES', 'Process')
$previousProjectCatalog = [Environment]::GetEnvironmentVariable('KA_PROJECT_PROMPT_CATALOG', 'Process')
$runtimeExitCode = 1
try {
  if ($ProjectRoot) {
    if (-not [IO.Path]::IsPathRooted($ProjectRoot)) {
      throw '-ProjectRoot must be an absolute path.'
    }
    $resolvedProjectRoot = [IO.Path]::GetFullPath($ProjectRoot)
    if (-not (Test-Path -LiteralPath $resolvedProjectRoot -PathType Container)) {
      throw "-ProjectRoot does not identify an existing project directory: $resolvedProjectRoot"
    }
    $imageGenerationDirectory = "$([char]0x56FE)$([char]0x7247)$([char]0x751F)$([char]0x6210)"
    $projectAssetsRoot = [IO.Path]::Combine($resolvedProjectRoot, 'assets')
    $projectPromptsRoot = [IO.Path]::Combine($projectAssetsRoot, $imageGenerationDirectory, 'prompts')
    $projectCatalog = [IO.Path]::Combine($projectPromptsRoot, 'catalog.json')
    if (-not (Test-Path -LiteralPath $projectCatalog -PathType Leaf)) {
      throw "Project Prompt Catalog is missing: $projectCatalog"
    }
    [Environment]::SetEnvironmentVariable(
      'KA_PROJECT_PROMPT_CATALOG',
      [IO.Path]::GetFullPath($projectCatalog),
      'Process'
    )
  } else {
    [Environment]::SetEnvironmentVariable('KA_PROJECT_PROMPT_CATALOG', $null, 'Process')
  }
  if ($bundledModules) {
    [Environment]::SetEnvironmentVariable('CODEX_NODE_MODULES', $bundledModules, 'Process')
  }
  & $runtimeExe @runtimeArguments
  $runtimeExitCode = $LASTEXITCODE
} catch {
  [Console]::Error.WriteLine("[ERROR] Node.js failed to start: $($_.Exception.Message)")
  $runtimeExitCode = 1
} finally {
  [Environment]::SetEnvironmentVariable('CODEX_NODE_MODULES', $previousModules, 'Process')
  [Environment]::SetEnvironmentVariable('KA_PROJECT_PROMPT_CATALOG', $previousProjectCatalog, 'Process')
}

exit $runtimeExitCode
