const text = (value) => typeof value === 'string' && value.trim() ? value.trim() : null

const stageIdForPhase = (phase) => {
  const value = text(phase)
  return value === 'waiting-generation' || value === 'complete' ? 'generation' : value
}

export function deriveWorkbenchExecutionState({
  snapshot,
  snapshotAvailable,
  snapshotStale = false,
  statusSummary,
  localTaskBusy,
  localTaskActuallyRunning,
  localTaskStageId,
}) {
  const pipeline = snapshot?.pipeline
  const execution = pipeline?.execution
  const snapshotIsAvailable = snapshotAvailable === undefined ? Boolean(snapshot) : snapshotAvailable === true
  const snapshotIsFresh = snapshotIsAvailable && snapshotStale !== true
  const snapshotExecutionKnown = snapshotIsFresh && ['live', 'stopped', 'unknown'].includes(execution?.liveness)
  const snapshotExecutionLive = snapshotExecutionKnown && execution?.liveness === 'live'
  const snapshotExecutionUnknown = snapshotExecutionKnown && execution?.liveness === 'unknown'
  const summaryExecutionLive = !snapshotIsFresh && statusSummary?.state === 'active'
  const externalExecutionLive = snapshotExecutionLive || summaryExecutionLive
  const externalExecutionUnknown = snapshotExecutionKnown && snapshotExecutionUnknown
  const serverStageId = snapshotExecutionLive
    ? text(execution?.stageId)
    : summaryExecutionLive
      ? stageIdForPhase(statusSummary?.phase)
      : null
  const externalPipelineExecutionLive = externalExecutionLive && Boolean(serverStageId)
  const activePipelineStageId = snapshotExecutionLive
    ? serverStageId
    : localTaskBusy
      ? text(localTaskStageId) ?? serverStageId
      : externalPipelineExecutionLive ? serverStageId : null
  const generationObservation = snapshotExecutionLive && execution?.stageId === 'generation'
    ? {
        sessionId: 'snapshot:generation',
        stageId: 'generation',
        startedAt: text(execution?.startedAt),
      }
    : null

  return {
    activePipelineStageId,
    generationObservation,
    pipelineActuallyRunning: Boolean(localTaskActuallyRunning || externalPipelineExecutionLive),
    projectBusy: Boolean(localTaskBusy || externalExecutionLive || externalExecutionUnknown || snapshotStale),
    snapshotPipelineActive: snapshotExecutionLive,
  }
}

export function deriveVisibleWorkbenchTask({ snapshot, activeTask }) {
  if (activeTask?.status !== 'failed') return activeTask ?? null
  const registration = snapshot?.pipeline?.externalAssetRegistration
  if (registration?.pendingConfiguration !== true) return activeTask
  const registeredAt = Date.parse(String(registration.registeredAt ?? ''))
  const taskStartedAt = Date.parse(String(activeTask.startedAt ?? activeTask.queuedAt ?? ''))
  return Number.isFinite(registeredAt) && Number.isFinite(taskStartedAt) && taskStartedAt <= registeredAt
    ? null
    : activeTask
}
