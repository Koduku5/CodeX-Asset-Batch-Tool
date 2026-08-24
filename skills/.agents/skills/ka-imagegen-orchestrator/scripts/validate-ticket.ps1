param(
    [Parameter(Mandatory = $true)]
    [string]$TicketPath
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

try {
    Import-Module (Join-Path $PSScriptRoot 'ticket-contract.psm1') -Force
    Read-KaImagegenTicket -TicketPath $TicketPath | ConvertTo-Json -Compress
    # A successful .ps1 invocation does not otherwise reset a caller's stale
    # $LASTEXITCODE. Workers use this explicit process contract.
    exit 0
} catch {
    [Console]::Error.WriteLine('INVALID_TICKET')
    exit 2
}
