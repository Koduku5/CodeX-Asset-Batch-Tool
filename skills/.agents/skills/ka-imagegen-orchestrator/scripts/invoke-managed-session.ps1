param(
    [Parameter(Mandatory = $true)][string]$TicketPath,
    [Parameter(Mandatory = $true)][ValidateSet('controller', 'worker')][string]$Role,
    [Parameter(Mandatory = $true)][ValidateSet('inspect', 'register', 'heartbeat', 'terminal', 'dequeue', 'ack')][string]$Action,
    [int]$Slot = 0,
    [string]$ThreadId = '',
    [string]$HostId = '',
    [string]$ClaimId = '',
    [ValidateSet('idle', 'accepting', 'running', 'paused', 'draining', 'completed', 'isolated', 'blocked', 'archived')]
    [string]$State = 'running'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

try {
    Import-Module (Join-Path $PSScriptRoot 'ticket-contract.psm1') -Force
    $ticket = Read-KaImagegenTicket -TicketPath $TicketPath
    if ($ticket.poolGeneration -lt 1) { throw 'LEGACY_TICKET' }
    if ($Role -eq 'worker' -and ($Slot -lt 1 -or $Slot -gt $ticket.concurrency)) { throw 'SLOT' }
    if ($Action -ne 'inspect' -and ([string]::IsNullOrWhiteSpace($ThreadId) -or [string]::IsNullOrWhiteSpace($HostId))) {
        throw 'IDENTITY'
    }
    $request = [ordered]@{
        projectRoot = $ticket.projectRoot
        projectId = $ticket.projectId
        lane = $ticket.workKind
        poolGeneration = $ticket.poolGeneration
        role = $Role
        slot = if ($Role -eq 'worker') { $Slot } else { $null }
        action = $Action
        threadId = if ($Action -eq 'inspect') { $null } else { $ThreadId }
        hostId = if ($Action -eq 'inspect') { $null } else { $HostId }
        executionId = $ticket.executionId
        batchId = $ticket.batchId
        claimId = if ([string]::IsNullOrWhiteSpace($ClaimId)) { $null } else { $ClaimId }
        dispatchAttemptId = if ([string]::IsNullOrWhiteSpace($ticket.dispatchAttemptId)) { $null } else { $ticket.dispatchAttemptId }
        state = $State
    }
    $gateway = Join-Path $PSScriptRoot 'managed-session-gateway.mjs'
    $managedSessionsModule = Join-Path $ticket.softwareScriptsRoot 'lib\managed-imagegen-sessions.mjs'
    $moduleItem = Get-Item -LiteralPath $managedSessionsModule -Force
    if ($moduleItem.PSIsContainer `
        -or (($moduleItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)) {
        throw 'MANAGED_SESSION_RUNTIME_UNAVAILABLE'
    }
    $requestJson = $request | ConvertTo-Json -Compress -Depth 10
    $requestBase64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($requestJson))
    $result = & node $gateway $requestBase64 $managedSessionsModule
    if ($LASTEXITCODE -ne 0) { throw 'GATEWAY' }
    $result
    exit 0
} catch {
    [Console]::Error.WriteLine([string]$_.Exception.Message)
    exit 2
}
