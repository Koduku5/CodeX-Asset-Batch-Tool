const ACTIVE_LABELS = Object.freeze({
  'waiting-safe-stop': '等待当前项目收尾…',
  preparing: '正在准备任务…',
  classifying: '正在判断提示词分支…',
  'queue-ready': '正在自动接管…',
  dispatching: '正在自动接管…',
  generating: '任务进行中',
  recovering: '正在自动恢复…',
  'recovering-output': '正在恢复未落库图片…',
  pausing: '正在暂停…'
});

export function deriveGenerationCommandState({
  busy = false,
  dirty = false,
  enabledSheetCount = 0,
  projectId = null,
  run = null
} = {}) {
  const phase = String(run?.phase ?? 'idle');
  const active = Object.hasOwn(ACTIVE_LABELS, phase);
  const canContinue = run?.canContinue === true && !dirty;
  const completed = phase === 'completed' && !dirty && run?.canStart !== true;
  const cancelled = phase === 'cancelled';
  const recoveryBlocked = run?.recovery?.state === 'blocked';
  const primaryAction = active
    ? null
    : canContinue ? 'continue'
      : completed && !dirty ? null : 'start';
  const primaryLabel = active
    ? ACTIVE_LABELS[phase]
    : canContinue ? (recoveryBlocked ? '重新检查恢复状态' : '继续任务')
      : completed && !dirty ? '本批次已完成'
        : cancelled && !dirty ? '保存并开始新任务'
          : '保存并开始任务';
  return Object.freeze({
    abandonRecoveryDisabled: busy || !projectId || !recoveryBlocked,
    discardQueueDisabled: busy || !projectId || run?.canCancel !== true,
    pauseDisabled: busy || !projectId || run?.canPause !== true,
    primaryAction,
    primaryDisabled: busy || !projectId || !enabledSheetCount || primaryAction === null,
    primaryLabel,
    reclassifyDisabled: busy || dirty || !projectId || !enabledSheetCount || run?.canReclassify === false,
    showAbandonRecovery: recoveryBlocked,
    showDiscardQueue: run?.canCancel === true,
    showPause: run?.canPause === true
  });
}

/**
 * @param {{
 *   dirty?: boolean,
 *   projectId?: string | null,
 *   revision?: number,
 *   run?: { presetConfirmedAt?: string | null } | null
 * }} [options]
 */
export function existingPresetForReclassification({
  dirty = false,
  projectId = null,
  revision = 0,
  run = null
} = {}) {
  const confirmedAt = run?.presetConfirmedAt;
  if (dirty || typeof projectId !== 'string' || !projectId
    || typeof confirmedAt !== 'string' || !Number.isFinite(Date.parse(confirmedAt))) return null;
  return Object.freeze({
    projectId,
    revision,
    preset: Object.freeze({ confirmedAt })
  });
}
