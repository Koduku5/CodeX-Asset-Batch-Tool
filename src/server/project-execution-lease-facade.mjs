const ACTION_PHASE = Object.freeze({
  'environment-check': 'split', split: 'split', 'analyze-screenplay': 'analysis',
  'build-world-overview': 'world-overview', 'complete-asset-visual-specs': 'asset-visual-specs',
  'finalize-after-confirmation': 'asset-visual-specs', 'validate-and-build-workbook': 'excel',
  'build-scoped-workbook': 'split', 'build-builtin-queue': 'excel',
  'classify-prompt-branches': 'excel', 'run-full-pipeline': 'split',
  'run-split-stage': 'split', 'run-analysis-stage': 'analysis',
  'run-world-overview-stage': 'world-overview',
  'run-asset-visual-specs-stage': 'asset-visual-specs', 'run-excel-stage': 'excel'
});

export const createProjectExecutionLeaseFacade = ({ claim, renew, now, builtinLeaseMs }) => {
  const acquirePipelineTask = ({ projectId, action }) => claim({
    projectId,
    owner: 'pipeline',
    state: 'queued',
    phase: ACTION_PHASE[action] ?? 'operation',
    label: '本地流水线任务',
    action
  });

  const beginBuiltinImagegen = ({ projectId, executionId }) => claim({
    projectId,
    executionId,
    owner: 'builtin-imagegen',
    state: 'prepared',
    phase: 'generation',
    label: '等待内置 ImageGen 接管'
  });

  const renewBuiltinImagegen = async (context) => {
    if (!context || context.owner !== 'builtin-imagegen') {
      throw new TypeError('builtin ImageGen execution context is required');
    }
    const renewedAt = now();
    if (!(renewedAt instanceof Date) || !Number.isFinite(renewedAt.getTime())) {
      throw new TypeError('now must return a valid Date');
    }
    return renew(context, {
      state: 'running',
      phase: 'generation',
      label: '内置 ImageGen 批量出图',
      expiresAt: new Date(renewedAt.getTime() + builtinLeaseMs).toISOString()
    });
  };

  return Object.freeze({ acquirePipelineTask, beginBuiltinImagegen, renewBuiltinImagegen });
};
