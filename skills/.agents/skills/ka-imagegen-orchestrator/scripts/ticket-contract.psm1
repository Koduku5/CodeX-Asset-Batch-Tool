Set-StrictMode -Version Latest

function Test-KaJsonInteger {
    param([object]$Value)
    return $Value -is [int] -or $Value -is [long]
}

function ConvertFrom-KaCodePoints {
    param([int[]]$Value)
    return -join @($Value | ForEach-Object { [char]$_ })
}

function Get-KaSha256 {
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

function Assert-KaExactProperties {
    param([object]$Value, [string[]]$Expected)
    $actual = @($Value.PSObject.Properties.Name | Sort-Object)
    $wanted = @($Expected | Sort-Object)
    if (@(Compare-Object $actual $wanted).Count -ne 0) {
        throw 'FIELDS'
    }
}

function Read-KaImagegenTicket {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)]
        [string]$TicketPath
    )

    if (-not [IO.Path]::IsPathRooted($TicketPath)) { throw 'ABSOLUTE' }
    $resolvedPath = [IO.Path]::GetFullPath($TicketPath)
    $before = Get-Item -LiteralPath $resolvedPath -Force
    if ($before.PSIsContainer `
        -or (($before.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) `
        -or $before.Length -le 0 `
        -or $before.Length -gt 65536) {
        throw 'FILE'
    }

    $beforeHash = Get-KaSha256 $resolvedPath
    $utf8 = [Text.UTF8Encoding]::new($false, $true)
    $ticket = [IO.File]::ReadAllText($resolvedPath, $utf8) | ConvertFrom-Json
    if ($null -eq $ticket -or $ticket -isnot [pscustomobject]) { throw 'JSON' }

    $legacyBaseProperties = @(
        'version', 'kind', 'projectId', 'projectName', 'dispatcherTitle',
        'projectRoot', 'softwareScriptsRoot', 'executionId', 'concurrency'
    )
    $actualProperties = @($ticket.PSObject.Properties.Name)
    $isGallery = $actualProperties -contains 'workKind' `
        -or $actualProperties -contains 'batchId' `
        -or $actualProperties -contains 'resume'
    if (-not (Test-KaJsonInteger $ticket.version) -or $ticket.version -notin @(2, 3)) { throw 'VERSION' }
    $isV3 = $ticket.version -eq 3
    $v3Properties = @(
        'lane', 'poolGeneration', 'controllerKey', 'dispatchAttemptId',
        'poolCapacity', 'workerCount'
    )
    $expectedProperties = if ($isGallery) {
        $legacyBaseProperties + @('workKind', 'batchId', 'resume') + $(if ($isV3) { $v3Properties } else { @() })
    } else {
        $legacyBaseProperties + $(if ($isV3) { $v3Properties } else { @() })
    }
    Assert-KaExactProperties $ticket $expectedProperties

    foreach ($property in @(
        'kind', 'projectId', 'projectName', 'dispatcherTitle',
        'projectRoot', 'softwareScriptsRoot', 'executionId'
    )) {
        if ($ticket.$property -isnot [string] `
            -or [string]::IsNullOrWhiteSpace($ticket.$property)) {
            throw 'TEXT'
        }
    }
    if ($ticket.kind -cne 'ka-imagegen-orchestrator') { throw 'KIND' }
    if ($ticket.executionId -cnotmatch '^execution-[a-f0-9]{32}$') { throw 'EXECUTION' }
    if (-not (Test-KaJsonInteger $ticket.concurrency) `
        -or $ticket.concurrency -lt 1 `
        -or $ticket.concurrency -gt 4) {
        throw 'CONCURRENCY'
    }
    if (-not [IO.Path]::IsPathRooted($ticket.projectRoot) `
        -or -not [IO.Path]::IsPathRooted($ticket.softwareScriptsRoot)) {
        throw 'ROOTS'
    }
    $workKind = if ($isGallery) { $ticket.workKind } else { 'generation' }
    if ($isV3) {
        if ($ticket.lane -isnot [string] -or $ticket.lane -cne $workKind) { throw 'LANE' }
        if (-not (Test-KaJsonInteger $ticket.poolGeneration) -or $ticket.poolGeneration -lt 1) {
            throw 'POOL_GENERATION'
        }
        foreach ($property in @('controllerKey', 'dispatchAttemptId')) {
            if ($ticket.$property -isnot [string] -or $ticket.$property -cnotmatch '^[a-f0-9]{32}$') {
                throw 'DISPATCH_IDENTITY'
            }
        }
        if (-not (Test-KaJsonInteger $ticket.poolCapacity) -or $ticket.poolCapacity -ne 4) {
            throw 'POOL_CAPACITY'
        }
        if (-not (Test-KaJsonInteger $ticket.workerCount) `
            -or $ticket.workerCount -lt 1 `
            -or $ticket.workerCount -gt $ticket.concurrency) {
            throw 'WORKER_COUNT'
        }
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
    }
    if ($isV3) {
        $prefix = if ($workKind -ceq 'generation') {
            ConvertFrom-KaCodePoints @(0x51FA, 0x56FE, 0x8C03, 0x5EA6)
        } elseif ($workKind -ceq 'gallery-revision') {
            ConvertFrom-KaCodePoints @(0x8FD4, 0x4FEE, 0x8C03, 0x5EA6)
        } else {
            ConvertFrom-KaCodePoints @(0x884D, 0x751F, 0x8C03, 0x5EA6)
        }
        $separator = [char]0xFF5C
        if ($ticket.dispatcherTitle -cne ($prefix + $separator + $ticket.projectName + $separator + (ConvertFrom-KaCodePoints @(0x8FD0, 0x884C, 0x4E2D)))) {
            throw 'TITLE'
        }
    } else {
        $titleSuffix = if ($isGallery -and $ticket.workKind -ceq 'gallery-revision') {
            ConvertFrom-KaCodePoints @(0x8FD4, 0x4FEE, 0x9879, 0x76EE, 0x8C03, 0x5EA6, 0x4F1A, 0x8BDD)
        } elseif ($isGallery) {
            ConvertFrom-KaCodePoints @(0x884D, 0x751F, 0x9879, 0x76EE, 0x8C03, 0x5EA6, 0x4F1A, 0x8BDD)
        } else {
            ConvertFrom-KaCodePoints @(0x9879, 0x76EE, 0x8C03, 0x5EA6, 0x4F1A, 0x8BDD)
        }
        if ($ticket.dispatcherTitle -cne ($ticket.projectName + $titleSuffix)) { throw 'TITLE' }
    }

    $after = Get-Item -LiteralPath $resolvedPath -Force
    $afterHash = Get-KaSha256 $resolvedPath
    if ($before.Length -ne $after.Length `
        -or $before.LastWriteTimeUtc -ne $after.LastWriteTimeUtc `
        -or $beforeHash -cne $afterHash) {
        throw 'CHANGED'
    }

    return [pscustomobject][ordered]@{
        ticketPath = $resolvedPath
        projectId = $ticket.projectId
        projectName = $ticket.projectName
        dispatcherTitle = $ticket.dispatcherTitle
        projectRoot = [IO.Path]::GetFullPath($ticket.projectRoot)
        softwareScriptsRoot = [IO.Path]::GetFullPath($ticket.softwareScriptsRoot)
        executionId = $ticket.executionId
        concurrency = [int]$ticket.concurrency
        poolCapacity = if ($isV3) { [int]$ticket.poolCapacity } else { [int]$ticket.concurrency }
        workerCount = if ($isV3) { [int]$ticket.workerCount } else { [int]$ticket.concurrency }
        poolGeneration = if ($isV3) { [int]$ticket.poolGeneration } else { 0 }
        controllerKey = if ($isV3) { $ticket.controllerKey } else { '' }
        dispatchAttemptId = if ($isV3) { $ticket.dispatchAttemptId } else { '' }
        workKind = $workKind
        batchId = if ($isGallery) { $ticket.batchId } else { $null }
        resume = if ($isGallery) { $ticket.resume } else { $null }
    }
}

Export-ModuleMember -Function Read-KaImagegenTicket
