const CANCELLING_PHASES = new Set(['cancelling', 'cancelling_rebuild']);

const safeCount = (value) => Number.isSafeInteger(value) && value >= 0 ? value : 0;

const countdown = (deadlineAt, now) => {
  if (typeof deadlineAt !== 'string') return null;
  const deadline = Date.parse(deadlineAt);
  if (!Number.isFinite(deadline) || !Number.isFinite(now)) return null;
  const seconds = Math.max(0, Math.ceil((deadline - now) / 1000));
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
};

export function deriveGenerationSafeDrainPresentation(run, { now = Date.now() } = {}) {
  const phase = String(run?.phase ?? 'idle');
  if (phase === 'pausing') {
    const active = safeCount(run?.counts?.active);
    return Object.freeze({
      visible: true,
      headline: '正在暂停…',
      details: Object.freeze([
        '已停止领取新项目',
        `当前还有 ${active} 张正在出图、落库或恢复`,
      ]),
      countdown: null,
      rebuildPending: false,
    });
  }

  if (!CANCELLING_PHASES.has(phase)) return null;

  const active = safeCount(run?.cancellation?.active);
  const pending = safeCount(run?.counts?.pending);
  const quarantined = Math.max(
    safeCount(run?.blockedCount),
    safeCount(run?.cancellation?.blocked),
    Array.isArray(run?.quarantinedResults) ? run.quarantinedResults.length : 0,
  );
  const remaining = countdown(run?.cancellation?.deadlineAt, now);
  const rebuildPending = run?.postCancelIntent === 'rebuild'
    && run?.pendingRebuildConfig !== null
    && typeof run?.pendingRebuildConfig === 'object';
  const details = [
    '已停止领取新项目',
    `已保存 ${safeCount(run?.cancellation?.recovered)} 张`,
    `等待证据 ${active} 张`,
    `隔离 ${quarantined} 张`,
    // The public handoff contract already excludes active claims from
    // counts.pending. Subtracting active again would under-report work that
    // has never started.
    `未生成 ${pending} 张`,
    ...(remaining === null ? [] : [`剩余 ${remaining}`]),
    ...(rebuildPending ? [
      '收尾完成后将自动重新判断并从头建立新批次',
      '本次使用的是点击重建时保存的配置',
    ] : []),
  ];

  return Object.freeze({
    visible: true,
    headline: '正在安全结束旧出图任务',
    details: Object.freeze(details),
    countdown: remaining,
    rebuildPending,
  });
}
