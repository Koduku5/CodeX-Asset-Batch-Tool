function Get-PipelineCurrentProcessStartTime {
  $process = Get-Process -Id $PID -ErrorAction Stop
  return $process.StartTime.ToUniversalTime().ToString('o')
}

function Read-PipelineLockFile {
  param([Parameter(Mandatory = $true)][string]$Path)
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
  try {
    $lock = Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json
  } catch {
    throw "流水线锁无法读取，禁止猜测恢复：$Path"
  }
  if (
    $lock -isnot [pscustomobject] -or
    [string]::IsNullOrWhiteSpace([string]$lock.kind) -or
    [string]::IsNullOrWhiteSpace([string]$lock.key)
  ) {
    throw "流水线锁结构无效，禁止继续：$Path"
  }
  return $lock
}

function Get-PipelineProcessIdentityState {
  param(
    [Parameter(Mandatory = $true)][object]$ProcessId,
    [Parameter(Mandatory = $true)][object]$ProcessStartTime,
    [Parameter(Mandatory = $true)][object]$HostName
  )
  if ([string]$HostName -ine [Environment]::MachineName) { return 'unknown' }
  $ownerPid = 0
  if (-not [int]::TryParse([string]$ProcessId, [ref]$ownerPid) -or $ownerPid -lt 1) {
    return 'unknown'
  }
  try {
    $expectedStart = [DateTimeOffset]::Parse([string]$ProcessStartTime).UtcDateTime
  } catch {
    return 'unknown'
  }
  $process = Get-Process -Id $ownerPid -ErrorAction SilentlyContinue
  if ($null -eq $process) { return 'dead' }
  try {
    $actualStart = $process.StartTime.ToUniversalTime()
  } catch {
    return 'unknown'
  }
  if ([Math]::Abs(($actualStart - $expectedStart).TotalSeconds) -le 5) {
    return 'alive'
  }
  return 'identity_mismatch'
}

function Get-PipelineLockOwnerState {
  param([Parameter(Mandatory = $true)][object]$Lock)

  if (
    [int]$Lock.protocolVersion -ne 2 -or
    [string]$Lock.leaseMode -cne 'transient' -or
    [string]::IsNullOrWhiteSpace([string]$Lock.token)
  ) {
    return 'unknown'
  }
  return Get-PipelineProcessIdentityState `
    -ProcessId $Lock.processId `
    -ProcessStartTime $Lock.processStartTime `
    -HostName $Lock.host
}
