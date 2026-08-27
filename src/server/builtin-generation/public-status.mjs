const TERMINAL_PHASES = new Set([
  'completed', 'completed_with_failures', 'completed_with_blocked', 'cancelled'
]);
const CANCELLING_PHASES = new Set(['cancelling', 'cancelling_rebuild']);

const EMPTY_COUNTS = Object.freeze({
  total: 0,
  selected: 0,
  unselected: 0,
  pending: 0,
  completed: 0,
  failed: 0,
  active: 0
});

const MESSAGE_BY_PHASE = Object.freeze({
  idle: '等待保存批次配置并开始任务',
  'waiting-safe-stop': '已停止领取新项，正在等待当前出图项目安全收尾',
  preparing: '正在准备提示词分支判断',
  classifying: '正在判断提示词分支并建立最终队列',
  'queue-ready': '最终队列已就绪，正在等待桌面宿主自动派发',
  dispatching: '已自动派发，正在等待 Codex 项目调度会话接管',
  generating: 'Codex 内置 ImageGen 正在处理队列',
  recovering: '连接或会话暂时中断，系统正在自动恢复',
  'recovering-output': '正在自动恢复已生成但尚未落库的图片',
  cancelling: '正在安全结束旧出图会话；已停止领取新项目',
  cancelling_rebuild: '正在安全结束旧出图会话；收尾完成后将自动从冻结配置重建',
  pausing: '暂停请求已保存，正在等待当前项目收尾',
  paused: '任务已由用户暂停，不会自动恢复',
  'attention-required': '任务需要人工处理',
  completed: '本批次已完成，不会再次自动复用',
  completed_with_failures: '本批次已结束，部分项目生成失败',
  completed_with_blocked: '本批次已结束，存在需要处理的安全阻断结果',
  cancelled: '当前队列已取消，已生成图片和历史进度均已保留'
});

export const builtinGenerationPublicStatus = ({ projectId, run, handoff, preset }) => {
  const phase = run?.phase ?? 'idle';
  const paused = run?.desiredState === 'paused' || handoff?.reasonCode === 'USER_PAUSED';
  const terminal = run ? TERMINAL_PHASES.has(run.phase) : handoff?.status === 'completed';
  const presetMatchesRun = !run || preset?.confirmedAt === run.presetConfirmedAt;
  const hasPending = Number(handoff?.counts?.pending ?? 0) > 0;
  const legacyContinuable = !run && hasPending && (
    ['ready', 'active'].includes(handoff?.status)
    || ['USER_PAUSED', 'HANDOFF_PENDING', 'ACTIVE_STATE_UNOWNED'].includes(handoff?.reasonCode)
  );
  const defaultMessage = phase === 'idle' && legacyContinuable
    ? '检测到未完成的历史队列，可以继续任务'
    : MESSAGE_BY_PHASE[phase];
  const persistedRecovery = run?.persistenceRecovery ?? {
    state: 'idle', detected: 0, recovered: 0, retryQueued: 0,
    blocked: 0, nextRetryAt: null, message: ''
  };
  const cancellation = run?.cancellation ?? {
    state: 'idle', startedAt: null, deadlineAt: null, completedAt: null,
    active: 0, recovered: 0, retryQueued: 0, blocked: 0, message: ''
  };
  const sessionTermination = run?.sessionTermination ?? {
    state: 'idle', executionId: null, requestedAt: null, deadlineAt: null,
    acknowledgedAt: null, activeClaims: 0, message: ''
  };
  return Object.freeze({
    version: 4,
    projectId,
    runId: run?.runId ?? null,
    desiredState: run?.desiredState ?? null,
    mode: run?.mode ?? null,
    intent: run?.intent ?? null,
    postCancelIntent: run?.postCancelIntent ?? 'none',
    quarantinedResults: run?.quarantinedResults ?? [],
    blockedCount: run?.blockedCount ?? 0,
    projectIntegrityBlocked: run?.projectIntegrityBlocked ?? false,
    pendingRebuildConfig: run?.pendingRebuildConfig ?? null,
    phase,
    reasonCode: run?.projectIntegrityBlocked ? 'PROJECT_INTEGRITY_BLOCKED'
      : !presetMatchesRun ? 'PRESET_REVISION_MISMATCH'
      : run?.phase === 'attention-required' ? 'ATTENTION_REQUIRED'
        : run?.phase === 'recovering-output' ? 'OUTPUT_PERSISTENCE_RECOVERING'
        : run?.phase === 'recovering' ? 'AUTO_RECOVERING'
          : handoff?.reasonCode ?? 'NO_RUN',
    message: run?.projectIntegrityBlocked
      ? '检测到项目正式状态冲突；新 claim、自动重建、注册表替换和项目删除均已安全阻止。'
      : CANCELLING_PHASES.has(run?.phase) && cancellation.message
      ? cancellation.message
      : !presetMatchesRun
      ? '批次配置已变化，请保存当前配置并开始新任务'
      : phase === 'recovering-output' && persistedRecovery.message
        ? persistedRecovery.message
      : run?.phase === 'attention-required' && run.lastError
        ? run.lastError
        : defaultMessage ?? handoff?.message ?? '等待任务状态',
    counts: handoff?.counts ?? EMPTY_COUNTS,
    retry: Object.freeze({
      attempt: run?.recoveryAttempt ?? 0,
      nextRetryAt: run?.nextRetryAt ?? null,
      lastError: run?.lastError ?? ''
    }),
    recovery: Object.freeze({
      state: persistedRecovery.state,
      detected: persistedRecovery.detected,
      recovered: persistedRecovery.recovered,
      retryQueued: persistedRecovery.retryQueued,
      blocked: persistedRecovery.blocked,
      nextRetryAt: persistedRecovery.nextRetryAt,
      message: persistedRecovery.message
    }),
    cancellation: Object.freeze({ ...cancellation }),
    sessionTermination: Object.freeze({ ...sessionTermination }),
    presetConfirmedAt: run?.presetConfirmedAt ?? preset?.confirmedAt ?? null,
    updatedAt: run?.updatedAt ?? null,
    canStart: !run?.projectIntegrityBlocked && (!run || TERMINAL_PHASES.has(run.phase)
      || (run.desiredState !== 'cancelled'
        && (!presetMatchesRun || run.phase === 'attention-required'))),
    canPause: Boolean(!run?.projectIntegrityBlocked && run
      && run.desiredState === 'running' && !terminal
      && phase !== 'recovering-output'),
    canContinue: Boolean(!run?.projectIntegrityBlocked && (
      (phase === 'paused' && paused && presetMatchesRun)
      || legacyContinuable
      || (run?.phase === 'attention-required' && run.desiredState !== 'cancelled'
        && presetMatchesRun)
    )),
    canReclassify: Boolean(preset && !run?.projectIntegrityBlocked
      && run?.desiredState !== 'cancelled'
      && !CANCELLING_PHASES.has(phase)),
    canCancel: Boolean(!run?.projectIntegrityBlocked && !CANCELLING_PHASES.has(phase)
      && ((run && !terminal)
      || (!run && handoff?.queueEstablished === true
        && !['completed', 'cancelled'].includes(handoff?.status)))),
    canCancelPendingRebuild: Boolean(
      !run?.projectIntegrityBlocked
      && run?.postCancelIntent === 'rebuild' && run?.pendingRebuildConfig
    )
  });
};
