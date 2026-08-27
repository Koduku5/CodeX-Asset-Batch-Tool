const ACTIVE_LABELS = Object.freeze({
  'waiting-safe-stop': '等待当前项目收尾…',
  preparing: '正在准备任务…',
  classifying: '正在判断提示词分支…',
  'queue-ready': '正在自动接管…',
  dispatching: '正在自动接管…',
  generating: '任务进行中',
  recovering: '正在继续…',
  'recovering-output': '正在恢复未落库图片…',
  cancelling: '正在安全收尾…',
  cancelling_rebuild: '正在安全收尾，完成后自动重建…',
  pausing: '正在暂停…'
});
const PAUSABLE_PHASES = new Set([
  'preparing', 'classifying', 'queue-ready', 'dispatching', 'generating'
]);

export function deriveGenerationCommandState({
  busy = false,
  dirty = false,
  enabledSheetCount = 0,
  projectId = null,
  run = null
} = {}) {
  const phase = String(run?.phase ?? 'idle');
  const active = Object.hasOwn(ACTIVE_LABELS, phase);
  const canContinue = run?.canContinue === true;
  const completed = ['completed', 'completed_with_failures', 'completed_with_blocked']
    .includes(phase);
  const cancelled = phase === 'cancelled';
  const hasRun = typeof run?.runId === 'string' && Boolean(run.runId);
  const recoveryBlocked = run?.recovery?.state === 'blocked';
  const rebuildAfterCancel = phase === 'cancelling_rebuild'
    || (phase === 'cancelling' && run?.postCancelIntent === 'rebuild');
  const canCancelPendingRebuild = phase === 'cancelling_rebuild'
    && run?.canCancelPendingRebuild === true;
  const normalPausable = run?.canPause === true && PAUSABLE_PHASES.has(phase);
  const primaryAction = normalPausable
    ? 'pause'
    : active ? null
    : canContinue ? 'continue'
      : dirty && hasRun ? 'reclassify'
        : 'start';
  const primaryLabel = normalPausable
    ? '暂停任务'
    : active ? rebuildAfterCancel ? '正在安全收尾，完成后自动重建…' : ACTIVE_LABELS[phase]
    : canContinue ? (recoveryBlocked ? '重新检查恢复状态' : '继续当前批次')
      : dirty && hasRun ? '重新判断并从头重建'
        : completed ? '开始下一批'
          : cancelled ? '开始新批次'
            : '保存配置并开始首批';
  return Object.freeze({
    abandonRecoveryDisabled: busy || !projectId || !recoveryBlocked,
    discardQueueDisabled: busy || !projectId || run?.canCancel !== true,
    pauseDisabled: busy || !projectId || run?.canPause !== true,
    primaryAction,
    primaryDisabled: busy || !projectId || primaryAction === null
      || (primaryAction !== 'pause' && !enabledSheetCount),
    primaryLabel,
    reclassifyLabel: phase === 'pausing'
      ? '取消并从头重建'
      : '重新判断并从头重建',
    reclassifyDisabled: busy || rebuildAfterCancel || !projectId || !enabledSheetCount
      || run?.canReclassify === false,
    cancelPendingRebuildDisabled: busy || !projectId || !canCancelPendingRebuild,
    showAbandonRecovery: recoveryBlocked,
    showCancelPendingRebuild: canCancelPendingRebuild,
    showDiscardQueue: run?.canCancel === true,
    showReclassify: active || canContinue || !dirty,
    showPause: run?.canPause === true && primaryAction !== 'pause'
  });
}
