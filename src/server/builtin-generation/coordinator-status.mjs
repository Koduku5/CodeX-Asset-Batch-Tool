const RECOVERY_CODES = new Set([
  'RUNTIME_GENERATION_SWITCH_CONFLICT', 'RUNTIME_GENERATION_MISMATCH',
  'IMAGEGEN_SCHEDULER_RECOVERY_REQUIRED', 'PROJECT_NOT_FOUND',
  'PROJECT_ROOT_UNAVAILABLE', 'PROJECT_ROOT_IDENTITY_CONFLICT'
]);

export const projectGenerationCoordinatorStatus = (status, coordinator) => {
  if (!['queue-ready', 'recovering', 'recovering-output'].includes(status?.phase)
    || status.desiredState !== 'running') return status;
  const error = coordinator?.lastError;
  if (!error) return coordinator && status.phase === 'queue-ready' ? { ...status,
    message: '最终队列已就绪，正在等待后台出图调度' } : status;
  const reasonCode = /^[A-Z][A-Z0-9_]{0,95}$/u.test(error.code ?? '')
    ? error.code : 'IMAGEGEN_COORDINATOR_BLOCKED';
  const message = RECOVERY_CODES.has(reasonCode)
    ? '后台正在等待旧出图任务恢复，当前队列已保留。请打开旧任务所在的项目工作区处理恢复；找不到旧项目时请保留诊断记录，勿清空任务占位。'
    : '后台出图暂时无法启动，当前队列已保留。请检查运行时状态；后台将继续尝试恢复。';
  return { ...status, phase: 'attention-required', reasonCode,
    message: `${message}（${reasonCode}）`, canReclassify: false,
    retry: { ...status.retry, lastError: reasonCode } };
};
