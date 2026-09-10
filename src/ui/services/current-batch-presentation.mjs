import {
  builtinGenerationRunMessage,
  builtinGenerationRunProgress,
  deriveTaskProgress,
} from './task-progress.mjs';

const PHASE_LABELS = Object.freeze({
  idle: '等待批次配置',
  preparing: '准备提示词分支任务',
  classifying: '提示词分支任务',
  'queue-ready': '最终队列已就绪',
  dispatching: '正在等待 Codex 项目调度会话接管',
  generating: '本批次资产出图',
  recovering: '正在恢复出图任务',
  pausing: '正在暂停本批次',
  paused: '本批次已暂停',
  'attention-required': '本批次需要处理',
  completed: '本批次已完成',
  completed_with_failures: '本批次完成但有失败项',
  completed_with_blocked: '本批次存在安全阻断结果',
  cancelled: '当前队列已取消',
});

const normalizePhase = (phase) => {
  if (phase === 'waiting-safe-stop' || phase === 'recovering-output') return 'recovering';
  if (phase === 'cancelling' || phase === 'cancelling_rebuild') return 'pausing';
  return Object.hasOwn(PHASE_LABELS, phase) ? phase : 'idle';
};

const stateFor = (phase) => {
  if (phase === 'idle') return 'idle';
  if (phase === 'paused' || phase === 'pausing') return 'paused';
  if (phase === 'attention-required') return 'failed';
  if (phase === 'completed' || phase === 'completed_with_failures') return 'complete';
  if (phase === 'completed_with_blocked') return 'failed';
  if (phase === 'cancelled') return 'cancelled';
  return 'running';
};

const determinateProgress = (done, total) => {
  if (!Number.isSafeInteger(total) || total <= 0 || !Number.isSafeInteger(done) || done < 0) return null;
  const safeDone = Math.min(done, total);
  return Object.freeze({
    mode: 'determinate',
    done: safeDone,
    total,
    percent: Math.round((safeDone / total) * 100),
  });
};

const safeCount = (value) => Number.isSafeInteger(value) && value >= 0 ? value : 0;

export function deriveCurrentBatchPresentation({ activeTask, run }) {
  const rawPhase = String(run?.phase ?? 'idle');
  const phase = normalizePhase(rawPhase);
  const runProgress = builtinGenerationRunProgress(run);
  const liveClassification = rawPhase === 'classifying'
    && activeTask?.action === 'classify-prompt-branches';
  const classificationProgress = liveClassification ? deriveTaskProgress(activeTask) : null;
  const queueProgressPhase = [
    'generating', 'recovering', 'pausing', 'paused',
    'attention-required', 'completed', 'completed_with_failures',
    'completed_with_blocked', 'cancelled',
  ].includes(phase);
  const structuredProgress = queueProgressPhase
    ? determinateProgress(
      ['completed', 'completed_with_failures', 'completed_with_blocked'].includes(rawPhase)
        && Number.isSafeInteger(runProgress?.total)
        ? runProgress.total
        : runProgress?.done,
      runProgress?.total,
    )
    : null;
  const classificationHasReliableCount = classificationProgress
    && ['建立基础队列', '判断提示词分支'].includes(classificationProgress.phase);
  const classificationDeterminate = classificationHasReliableCount
    ? determinateProgress(classificationProgress.done, classificationProgress.total)
    : null;
  const progress = classificationDeterminate
    ?? structuredProgress
    ?? (phase === 'idle' || phase === 'cancelled'
      ? Object.freeze({ mode: 'none' })
      : Object.freeze({ mode: 'indeterminate' }));
  const label = classificationProgress?.phase
    ?? PHASE_LABELS[phase]
    ?? PHASE_LABELS.idle;
  const message = classificationProgress?.message
    ?? (rawPhase === 'idle'
      ? '等待保存批次配置并开始任务'
      : builtinGenerationRunMessage(run));

  return Object.freeze({
    source: 'generation',
    phase,
    label,
    message,
    completed: safeCount(run?.counts?.completed),
    failed: safeCount(run?.counts?.failed),
    progress,
    state: stateFor(phase),
  });
}

// Screenplay analysis is a separate upstream run. Its public status must win
// over a stale generation result, including an older completed or cancelled
// generation run. Once analysis returns null, the generation/production state
// can be shown again.
export function selectCurrentBatchPresentation({ generation, screenplay, projectStatusPending = false }) {
  if (screenplay?.source === 'screenplay-analysis') return screenplay;
  if (generation?.phase === 'idle' && screenplay) return screenplay;
  if (generation?.phase === 'idle' && projectStatusPending) return {
    ...generation, label: '正在读取项目状态', statusLabel: '同步中',
    message: '项目状态尚未读取完成，暂不显示运行进度。', progress: { mode: 'indeterminate' },
  };
  return generation;
}
