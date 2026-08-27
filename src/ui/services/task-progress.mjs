const ACTION_LABELS = Object.freeze({
  'classify-prompt-branches': '判断提示词分支并建立最终队列',
  'build-builtin-queue': '建立内置出图队列',
  'builtin-generation': '内置 ImageGen 自动任务',
  'validate-and-build-workbook': '校验并建立资产表',
});

const ACTION_STAGE_LABELS = Object.freeze({
  'classify-prompt-branches': '提示词分支任务',
  'build-builtin-queue': '内置出图队列',
  'builtin-generation': '内置出图任务',
  'validate-and-build-workbook': '资产表任务',
});

const ACTIVE_STATUSES = new Set(['queued', 'running', 'pausing']);
const TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'paused', 'waiting_for_review']);
const COUNT_PATTERNS = Object.freeze([
  /第\s*(\d+)\s*\/\s*(\d+)\s*项/u,
  /[（(]\s*(\d+)\s*\/\s*(\d+)\s*[）)]/u,
  /\b(\d+)\s*\/\s*(\d+)\b/u,
]);

const normalizeLine = (value) => String(value ?? '')
  .replace(/\r/gu, '')
  .replace(/[ \t]+/gu, ' ')
  .trim();

const visibleLogLines = (text) => String(text ?? '')
  .split('\n')
  .map(normalizeLine)
  .filter((line) => line && !/^KA_AGENT_RESULT\s+\{/u.test(line));

const countFromLine = (line) => {
  for (const pattern of COUNT_PATTERNS) {
    const match = line.match(pattern);
    if (match) {
      const done = Number(match[1]);
      const total = Number(match[2]);
      if (Number.isSafeInteger(done) && Number.isSafeInteger(total) && total > 0 && done >= 0) {
        return { done: Math.min(done, total), total };
      }
    }
  }
  return { done: null, total: null };
};

const phaseForLine = (line, action) => {
  if (/无分支的基础队列|基础队列候选/u.test(line)) return '建立基础队列';
  if (/正在判断提示词分支|提示词分支判断(?:准备完成|已)|触发限流/u.test(line)) return '判断提示词分支';
  if (/正式建队脚本|最终出图队列/u.test(line)) return '建立最终队列';
  if (/一致性校验|已完成/u.test(line) && action === 'classify-prompt-branches') return '校验最终队列';
  return ACTION_STAGE_LABELS[action] ?? '后台任务';
};

const fallbackMessage = (status, action) => {
  if (status === 'queued') return '任务已排队，等待后台进程启动';
  if (status === 'pausing') return '正在安全停止后台任务';
  if (status === 'succeeded') return '任务已完成';
  if (status === 'waiting_for_review') return '自动分析完成，等待人工审核';
  if (status === 'failed') return '任务执行失败，请展开日志查看原因';
  if (status === 'paused') return '任务已暂停';
  return `正在执行${ACTION_LABELS[action] ?? '后台任务'}`;
};

export function deriveTaskProgress(task) {
  const action = String(task?.action ?? '');
  const status = String(task?.status ?? '');
  const lines = visibleLogLines(task?.log?.text);
  const message = lines.at(-1) ?? fallbackMessage(status, action);
  const count = lines.reduce((current, line) => {
    const next = countFromLine(line);
    return next.total === null ? current : next;
  }, { done: null, total: null });
  const isActive = ACTIVE_STATUSES.has(status);
  const isTerminal = TERMINAL_STATUSES.has(status);
  const determinate = count.total !== null && (isActive || isTerminal);
  return Object.freeze({
    action,
    actionLabel: ACTION_LABELS[action] ?? '后台任务',
    phase: phaseForLine(message, action),
    message,
    done: determinate ? count.done : null,
    total: determinate ? count.total : null,
    status,
    isActive,
    isTerminal,
  });
}

const QUEUE_PROGRESS_PHASES = new Set([
  'waiting-safe-stop', 'generating', 'recovering', 'pausing', 'paused',
  'cancelling', 'cancelling_rebuild', 'attention-required', 'completed',
  'completed_with_failures', 'completed_with_blocked', 'cancelled'
]);

const ACTIVE_BUILTIN_GENERATION_PHASES = new Set([
  'waiting-safe-stop', 'preparing', 'classifying', 'queue-ready', 'dispatching',
  'generating', 'recovering', 'pausing', 'cancelling', 'cancelling_rebuild'
]);

export function builtinGenerationRunProgress(run) {
  if (!run || typeof run !== 'object' || Array.isArray(run)) return null;
  const phase = String(run.phase ?? 'idle');
  if (phase === 'idle') return null;
  const selected = Number.isSafeInteger(run.counts?.selected) ? run.counts.selected : 0;
  const completed = Number.isSafeInteger(run.counts?.completed) ? run.counts.completed : 0;
  const failed = Number.isSafeInteger(run.counts?.failed) ? run.counts.failed : 0;
  const determinate = QUEUE_PROGRESS_PHASES.has(phase) && selected > 0;
  return Object.freeze({
    active: ACTIVE_BUILTIN_GENERATION_PHASES.has(phase),
    done: determinate ? Math.min(selected, completed + failed) : null,
    phase,
    terminal: [
      'completed', 'completed_with_failures', 'completed_with_blocked',
      'cancelled', 'attention-required'
    ].includes(phase),
    total: determinate ? selected : null,
  });
}

export function builtinGenerationRunMessage(run) {
  const message = String(run?.message ?? '正在执行内置出图任务').trim() || '正在执行内置出图任务';
  const retryError = String(run?.retry?.lastError ?? '').trim();
  return run?.phase === 'recovering' && retryError
    ? `${message}：${retryError}`
    : message;
}

export function taskForBuiltinGenerationRun(run, task) {
  if (!run || run.phase === 'idle') return task;
  if (run.phase === 'classifying'
    && task?.action === 'classify-prompt-branches'
    && ACTIVE_STATUSES.has(String(task?.status ?? ''))) return task;
  const status = ['completed', 'completed_with_failures'].includes(run.phase) ? 'succeeded'
    : ['attention-required', 'completed_with_blocked'].includes(run.phase) ? 'failed'
      : ['paused', 'cancelled'].includes(run.phase) ? 'paused'
        : ['pausing', 'cancelling', 'cancelling_rebuild'].includes(run.phase)
          ? 'pausing' : 'running';
  return Object.freeze({
    action: 'builtin-generation',
    status,
    log: Object.freeze({ text: builtinGenerationRunMessage(run) })
  });
}

export function taskProgressForBuiltinGenerationRun(run, task) {
  const visibleTask = taskForBuiltinGenerationRun(run, task);
  const progress = deriveTaskProgress(visibleTask);
  const runProgress = builtinGenerationRunProgress(run);
  return Object.freeze({
    progress: runProgress !== null && runProgress.total !== null
      ? Object.freeze({ ...progress, done: runProgress.done, total: runProgress.total })
      : progress,
    task: visibleTask,
  });
}

export const taskProgressActionLabels = ACTION_LABELS;
