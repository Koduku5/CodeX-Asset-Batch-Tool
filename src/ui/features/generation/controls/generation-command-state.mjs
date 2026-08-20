export function deriveGenerationCommandState({
  busy = false,
  enabledSheetCount = 0,
  handoff = null,
  prepared = false,
  projectId = null,
} = {}) {
  const recoverOrphaned = handoff?.reasonCode === "ACTIVE_STATE_UNOWNED"
  const handoffPending = handoff?.reasonCode === "HANDOFF_PENDING"
  const activeBuiltin = handoff?.status === "active" && handoff?.activeBackend === "builtin"
  const queueCancelled = handoff?.reasonCode === "QUEUE_CANCELLED"
  const hasPendingWork = Number(handoff?.counts?.pending ?? 0) > 0
  const hasReusableProgress = hasPendingWork && (
    Number(handoff?.counts?.completed ?? 0) > 0
      || Number(handoff?.counts?.failed ?? 0) > 0
      || Number(handoff?.counts?.active ?? 0) > 0
      || Number(handoff?.quota?.claimed ?? 0) > 0
  )
  return Object.freeze({
    cancelDisabled: busy || !projectId || !(activeBuiltin || recoverOrphaned || handoffPending),
    discardQueueDisabled: busy || !projectId || !handoff?.queueEstablished
      || handoff?.status === "active",
    pauseDisabled: busy || !projectId || !activeBuiltin,
    primaryDisabled: busy || !projectId || !enabledSheetCount || !prepared || handoff?.status !== "ready",
    primaryLabel: queueCancelled
      ? "当前队列已取消"
      : handoff?.status === "completed" ? "本批次已完成"
      : hasReusableProgress ? "继续内置出图" : "开始内置出图",
    handoffPending,
    recoverOrphaned,
    showDiscardQueue: handoff?.queueEstablished === true && !queueCancelled,
    showQueueControls: activeBuiltin || recoverOrphaned || handoffPending,
  })
}

export function readyQueueCanRestorePreparedSnapshot({ configurationReady = false, handoff = null, state = null } = {}) {
  const enabledSheets = Array.isArray(state?.enabledSheets) ? state.enabledSheets : []
  const generationLimit = Number(String(state?.generationLimit ?? "").trim())
  const concurrency = Number(String(state?.builtinConcurrency ?? "").trim())
  return configurationReady
    && Boolean(state?.projectId)
    && state.userEditRevision === 0
    && handoff?.projectId === state.projectId
    && handoff?.status === "ready"
    && handoff?.reasonCode === "READY"
    && handoff?.queueEstablished === true
    && handoff?.presetConfigured === true
    && Number(handoff?.counts?.selected ?? 0) > 0
    && Number.isSafeInteger(generationLimit)
    && generationLimit >= 0
    && handoff?.quota?.limit === generationLimit
    && Number.isSafeInteger(concurrency)
    && handoff?.concurrency?.configured === concurrency
    && Array.isArray(handoff?.enabledSheets)
    && enabledSheets.length === handoff.enabledSheets.length
    && enabledSheets.every((sheet, index) => sheet === handoff.enabledSheets[index])
}

export function preparedSnapshotIsCurrent({ projectId, revision, state } = {}) {
  return Boolean(projectId)
    && state?.projectId === projectId
    && state?.draftRevision === revision
    && state?.preparedRevision === revision
}
