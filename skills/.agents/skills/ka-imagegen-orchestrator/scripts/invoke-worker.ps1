[CmdletBinding(PositionalBinding = $false)]
param(
    [Parameter(Mandatory = $true)]
    [string]$TicketPath,
    [Parameter(Mandatory = $true)]
    [int]$Slot,
    [Parameter(Mandatory = $true)]
    [string]$Action,
    [string]$ClaimId = '',
    [string]$GeneratedPath = '',
    [string]$ErrorCode = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Stop-KaWorkerGateway {
    param([string]$Code, [int]$ExitCode)
    [Console]::Error.WriteLine($Code)
    exit $ExitCode
}

try {
    Import-Module (Join-Path $PSScriptRoot 'ticket-contract.psm1') -Force
} catch {
    Stop-KaWorkerGateway 'WORKER_GATEWAY_UNAVAILABLE' 5
}

try {
    $ticket = Read-KaImagegenTicket -TicketPath $TicketPath
} catch {
    Stop-KaWorkerGateway 'INVALID_TICKET' 2
}

$hasClaimId = -not [string]::IsNullOrWhiteSpace($ClaimId)
$hasGeneratedPath = -not [string]::IsNullOrWhiteSpace($GeneratedPath)
$hasErrorCode = -not [string]::IsNullOrWhiteSpace($ErrorCode)
$actionIsValid = $Action -cin @('status', 'start', 'complete-and-next', 'fail-and-next')
$argumentsAreValid = $actionIsValid `
    -and $Slot -ge 1 `
    -and $Slot -le $ticket.concurrency `
    -and (
        (($Action -ceq 'status' -or $Action -ceq 'start') `
            -and -not $hasClaimId -and -not $hasGeneratedPath -and -not $hasErrorCode) `
        -or ($Action -ceq 'complete-and-next' `
            -and $hasClaimId -and $hasGeneratedPath -and -not $hasErrorCode) `
        -or ($Action -ceq 'fail-and-next' `
            -and $hasClaimId -and -not $hasGeneratedPath -and $hasErrorCode)
    )
if (-not $argumentsAreValid `
    -or ($hasClaimId -and $ClaimId -cnotmatch '^[a-f0-9-]{36}$') `
    -or ($hasErrorCode -and $ErrorCode -cnotmatch '^[A-Z][A-Z0-9_]{0,63}$') `
    -or ($hasGeneratedPath -and (
        -not [IO.Path]::IsPathRooted($GeneratedPath) `
        -or $GeneratedPath.IndexOfAny([char[]]@([char]0, [char]13, [char]10)) -ge 0
    ))) {
    Stop-KaWorkerGateway 'INVALID_WORKER_ARGUMENTS' 3
}

$nodeRunner = Join-Path $ticket.softwareScriptsRoot 'commands\node.ps1'
$workerScript = Join-Path $ticket.softwareScriptsRoot 'pipeline\imagegen_worker.mjs'
try {
    foreach ($runtimeFile in @($nodeRunner, $workerScript)) {
        $item = Get-Item -LiteralPath $runtimeFile -Force
        if ($item.PSIsContainer `
            -or (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)) {
            throw 'RUNTIME_FILE'
        }
    }
} catch {
    Stop-KaWorkerGateway 'WORKER_RUNTIME_UNAVAILABLE' 5
}

$runtimeArguments = @(
    $workerScript,
    $ticket.projectRoot
)
switch -CaseSensitive ($ticket.workKind) {
    'generation' {
        if ($null -ne $ticket.batchId -or $null -ne $ticket.resume) {
            Stop-KaWorkerGateway 'WORK_KIND_MISMATCH' 4
        }
        $runtimeArguments += @(
            'generation',
            $Action,
            '--execution-id', $ticket.executionId,
            '--slot', ([string]$Slot)
        )
    }
    'gallery-revision' {
        if ([string]::IsNullOrWhiteSpace($ticket.batchId) -or $ticket.resume -isnot [bool]) {
            Stop-KaWorkerGateway 'WORK_KIND_MISMATCH' 4
        }
        $runtimeArguments += @(
            'gallery',
            $Action,
            '--execution-id', $ticket.executionId,
            '--batch-id', $ticket.batchId,
            '--slot', ([string]$Slot),
            '--concurrency', ([string]$ticket.concurrency)
        )
    }
    'gallery-derivation' {
        if ([string]::IsNullOrWhiteSpace($ticket.batchId) -or $ticket.resume -isnot [bool]) {
            Stop-KaWorkerGateway 'WORK_KIND_MISMATCH' 4
        }
        $runtimeArguments += @(
            'gallery',
            $Action,
            '--execution-id', $ticket.executionId,
            '--batch-id', $ticket.batchId,
            '--slot', ([string]$Slot),
            '--concurrency', ([string]$ticket.concurrency)
        )
    }
    default {
        Stop-KaWorkerGateway 'WORK_KIND_UNSUPPORTED' 4
    }
}

if ($Action -ceq 'complete-and-next') {
    $runtimeArguments += @(
        '--claim-id', $ClaimId,
        '--generated-path', ([IO.Path]::GetFullPath($GeneratedPath))
    )
} elseif ($Action -ceq 'fail-and-next') {
    $runtimeArguments += @(
        '--claim-id', $ClaimId,
        '--error-code', $ErrorCode
    )
}

& $nodeRunner -ProjectRoot $ticket.projectRoot -RuntimeArguments $runtimeArguments
$runtimeExitCode = $LASTEXITCODE
if ($null -eq $runtimeExitCode) { $runtimeExitCode = 1 }
exit $runtimeExitCode
