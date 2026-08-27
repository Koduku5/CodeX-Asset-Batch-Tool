export const TERMINAL_PHASES = new Set([
  'completed', 'completed_with_failures', 'completed_with_blocked', 'cancelled'
]);
export const CANCELLING_PHASES = new Set(['cancelling', 'cancelling_rebuild']);
export const RECOVERABLE_HANDOFF_REASONS = new Set(['HANDOFF_PENDING', 'ACTIVE_STATE_UNOWNED']);
export const PREPARATION_REQUIRED_REASONS = new Set([
  'QUEUE_NOT_BUILT',
  'QUEUE_EMPTY',
  'QUEUE_PREPARATION_REQUIRED',
  'PRESET_NOT_CONFIGURED',
  'BATCH_NOT_ATTACHED',
  'BATCH_OUT_OF_SYNC',
  'PROGRESS_NOT_READY',
  'QUEUE_CANCELLED'
]);
export const PERMANENT_ERROR_CODES = new Set([
  'INVALID_PROJECT_ID',
  'PROJECT_ROOT_UNSAFE',
  'PROJECT_STORAGE_UNSAFE',
  'STATE_INVALID',
  'BUILTIN_PRESET_INVALID',
  'BUILTIN_PRESET_REQUIRED',
  'INVALID_BATCH_REQUEST',
  'NO_SELECTED_ITEMS',
  'QUEUE_MODE_UNSUPPORTED',
  'PROMPT_CATALOG_INVALID',
  'CLASSIFICATION_CACHE_UNSAFE',
  'CODEX_THREAD_PINNING_UNSUPPORTED',
  'SUPERVISOR_STATE_UNSAFE',
  'SUPERVISOR_STATE_INVALID'
]);
export const ATTENTION_HANDOFF_REASONS = new Set(['NO_SELECTED_ITEMS', 'QUEUE_MODE_UNSUPPORTED']);

const ACTIVE_TASK_STATUSES = new Set(['queued', 'running', 'pausing']);

export const isTime = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value));
export const isActiveTask = (task) => ACTIVE_TASK_STATUSES.has(String(task?.status ?? ''));
export const isClassificationTask = (task) => (
  String(task?.action ?? '') === 'classify-prompt-branches'
);
export const safeSupervisorMessage = (error, fallback) => String(error?.message || fallback)
  .replace(/[\u0000-\u001f\u007f]/gu, ' ')
  .trim()
  .slice(0, 500);
