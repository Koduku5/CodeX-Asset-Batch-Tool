export function deriveGenerationCommandState({
  busy = false,
  enabledSheetCount = 0,
  handoff = null,
  prepared = false,
  projectId = null,
} = {}) {
  const recoverOrphaned = handoff?.reasonCode === "ACTIVE_STATE_UNOWNED"
  const activeBuiltin = handoff?.status === "active" && handoff?.activeBackend === "builtin"
  const hasPriorOutput = Number(handoff?.counts?.completed ?? 0) > 0
    || Number(handoff?.quota?.claimed ?? 0) > 0
  return Object.freeze({
    cancelDisabled: busy || !projectId || !(activeBuiltin || recoverOrphaned),
    pauseDisabled: busy || !projectId || !activeBuiltin,
    primaryDisabled: busy || !projectId || !enabledSheetCount || !prepared || handoff?.status !== "ready",
    primaryLabel: hasPriorOutput ? "继续内置出图" : "开始内置出图",
    recoverOrphaned,
    showQueueControls: activeBuiltin || recoverOrphaned,
  })
}

export function preparedSnapshotIsCurrent({ projectId, revision, state } = {}) {
  return Boolean(projectId)
    && state?.projectId === projectId
    && state?.draftRevision === revision
    && state?.preparedRevision === revision
}
