param(
    [Parameter(Mandatory = $true)]
    [string]$TicketPath
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Test-JsonInteger {
    param([object]$Value)
    return $Value -is [int] -or $Value -is [long]
}

function ConvertFrom-CodePoints {
    param([int[]]$Value)
    return -join @($Value | ForEach-Object { [char]$_ })
}

function Get-Sha256 {
    param([string]$Path)
    $stream = [IO.File]::Open(
        $Path,
        [IO.FileMode]::Open,
        [IO.FileAccess]::Read,
        [IO.FileShare]::Read
    )
    try {
        $algorithm = [Security.Cryptography.SHA256]::Create()
        try {
            return [BitConverter]::ToString($algorithm.ComputeHash($stream)).Replace('-', '')
        } finally {
            $algorithm.Dispose()
        }
    } finally {
        $stream.Dispose()
    }
}

function Assert-ExactProperties {
    param([object]$Value, [string[]]$Expected)
    $actual = @($Value.PSObject.Properties.Name | Sort-Object)
    $wanted = @($Expected | Sort-Object)
    if (@(Compare-Object $actual $wanted).Count -ne 0) {
        throw 'FIELDS'
    }
}

try {
    if (-not [IO.Path]::IsPathRooted($TicketPath)) { throw 'ABSOLUTE' }
    $resolvedPath = [IO.Path]::GetFullPath($TicketPath)
    $before = Get-Item -LiteralPath $resolvedPath -Force
    if ($before.PSIsContainer `
        -or (($before.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) `
        -or $before.Length -le 0 `
        -or $before.Length -gt 65536) {
        throw 'FILE'
    }

    $beforeHash = Get-Sha256 $resolvedPath
    $utf8 = [Text.UTF8Encoding]::new($false, $true)
    $ticket = [IO.File]::ReadAllText($resolvedPath, $utf8) | ConvertFrom-Json
    if ($null -eq $ticket -or $ticket -isnot [pscustomobject]) { throw 'JSON' }

    $baseProperties = @(
        'version', 'kind', 'projectId', 'projectName', 'dispatcherTitle',
        'projectRoot', 'softwareScriptsRoot', 'executionId', 'concurrency'
    )
    $actualProperties = @($ticket.PSObject.Properties.Name)
    $isGallery = $actualProperties -contains 'workKind' `
        -or $actualProperties -contains 'batchId' `
        -or $actualProperties -contains 'resume'
    $expectedProperties = if ($isGallery) {
        $baseProperties + @('workKind', 'batchId', 'resume')
    } else {
        $baseProperties
    }
    Assert-ExactProperties $ticket $expectedProperties

    foreach ($property in @(
        'kind', 'projectId', 'projectName', 'dispatcherTitle',
        'projectRoot', 'softwareScriptsRoot', 'executionId'
    )) {
        if ($ticket.$property -isnot [string] `
            -or [string]::IsNullOrWhiteSpace($ticket.$property)) {
            throw 'TEXT'
        }
    }
    if (-not (Test-JsonInteger $ticket.version) -or $ticket.version -ne 2) { throw 'VERSION' }
    if ($ticket.kind -cne 'ka-imagegen-orchestrator') { throw 'KIND' }
    if ($ticket.executionId -cnotmatch '^execution-[a-f0-9]{32}$') { throw 'EXECUTION' }
    if (-not (Test-JsonInteger $ticket.concurrency) `
        -or $ticket.concurrency -lt 1 `
        -or $ticket.concurrency -gt 4) {
        throw 'CONCURRENCY'
    }
    if (-not [IO.Path]::IsPathRooted($ticket.projectRoot) `
        -or -not [IO.Path]::IsPathRooted($ticket.softwareScriptsRoot)) {
        throw 'ROOTS'
    }

    if ($isGallery) {
        if ($ticket.workKind -isnot [string] `
            -or $ticket.workKind -cnotin @('gallery-revision', 'gallery-derivation')) {
            throw 'WORK_KIND'
        }
        if ($ticket.batchId -isnot [string] `
            -or $ticket.batchId -cnotmatch '^rev-batch-[a-f0-9]{32}$' `
            -or $ticket.batchId.Substring(10) -cne $ticket.executionId.Substring(10)) {
            throw 'BATCH'
        }
        if ($ticket.resume -isnot [bool]) { throw 'RESUME' }
        $titleSuffix = if ($ticket.workKind -ceq 'gallery-revision') {
            ConvertFrom-CodePoints @(0x8FD4, 0x4FEE, 0x9879, 0x76EE, 0x8C03, 0x5EA6, 0x4F1A, 0x8BDD)
        } else {
            ConvertFrom-CodePoints @(0x884D, 0x751F, 0x9879, 0x76EE, 0x8C03, 0x5EA6, 0x4F1A, 0x8BDD)
        }
    } else {
        $titleSuffix = ConvertFrom-CodePoints @(0x9879, 0x76EE, 0x8C03, 0x5EA6, 0x4F1A, 0x8BDD)
    }
    if ($ticket.dispatcherTitle -cne ($ticket.projectName + $titleSuffix)) { throw 'TITLE' }

    $after = Get-Item -LiteralPath $resolvedPath -Force
    $afterHash = Get-Sha256 $resolvedPath
    if ($before.Length -ne $after.Length `
        -or $before.LastWriteTimeUtc -ne $after.LastWriteTimeUtc `
        -or $beforeHash -cne $afterHash) {
        throw 'CHANGED'
    }

    [ordered]@{
        ticketPath = $resolvedPath
        projectId = $ticket.projectId
        projectName = $ticket.projectName
        dispatcherTitle = $ticket.dispatcherTitle
        projectRoot = [IO.Path]::GetFullPath($ticket.projectRoot)
        softwareScriptsRoot = [IO.Path]::GetFullPath($ticket.softwareScriptsRoot)
        executionId = $ticket.executionId
        concurrency = [int]$ticket.concurrency
        workKind = if ($isGallery) { $ticket.workKind } else { 'generation' }
        batchId = if ($isGallery) { $ticket.batchId } else { $null }
        resume = if ($isGallery) { $ticket.resume } else { $null }
    } | ConvertTo-Json -Compress
    # A successful .ps1 invocation does not otherwise reset a caller's stale
    # $LASTEXITCODE. Workers use this explicit process contract.
    exit 0
} catch {
    [Console]::Error.WriteLine('INVALID_TICKET')
    exit 2
}
