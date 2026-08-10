const text = (value) => typeof value === 'string' && value.trim() ? value.trim() : null

const stageIdForPhase = (phase) => {
  const value = text(phase)
  return value === 'waiting-generation' || value === 'complete' ? 'generation' : value
}

const activeSnapshotStageId = (pipeline) => {
  if (pipeline?.state !== 'active') return null
  const phaseStageId = stageIdForPhase(pipeline.phase)
  const stages = Array.isArray(pipeline.stages) ? pipeline.stages : []
  return text(stages.find((stage) => stage?.state === 'active' && stage?.id === phaseStageId)?.id)
    ?? text(stages.find((stage) => stage?.state === 'active')?.id)
    ?? phaseStageId
}

export function deriveWorkbenchExecutionState({
  snapshot,
  statusSummary,
  localTaskBusy,
  localTaskActuallyRunning,
  localTaskStageId,
}) {
  const pipeline = snapshot?.pipeline
  const snapshotStateKnown = typeof pipeline?.state === 'string'
  const snapshotPipelineActive = pipeline?.state === 'active'
  const summaryPipelineActive = !snapshotStateKnown && statusSummary?.state === 'active'
  const authoritativePipelineActive = snapshotPipelineActive || summaryPipelineActive
  const snapshotStageId = activeSnapshotStageId(pipeline)
  const summaryStageId = summaryPipelineActive ? stageIdForPhase(statusSummary?.phase) : null
  const activePipelineStageId = authoritativePipelineActive
    ? snapshotStateKnown ? snapshotStageId : summaryStageId
    : localTaskBusy ? text(localTaskStageId) : null
  const generationObservation = snapshotPipelineActive && snapshotStageId === 'generation'
    ? {
        sessionId: 'snapshot:generation',
        stageId: 'generation',
        startedAt: text(pipeline?.currentTask?.startedAt),
      }
    : null

  return {
    activePipelineStageId,
    generationObservation,
    pipelineActuallyRunning: Boolean(localTaskActuallyRunning || authoritativePipelineActive),
    projectBusy: Boolean(localTaskBusy || authoritativePipelineActive),
    snapshotPipelineActive,
  }
}
