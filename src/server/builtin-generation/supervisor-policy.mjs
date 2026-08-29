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
  'SUPERVISOR_STATE_UNSAFE',
  'SUPERVISOR_STATE_INVALID'
]);
export const ATTENTION_HANDOFF_REASONS = new Set(['NO_SELECTED_ITEMS', 'QUEUE_MODE_UNSUPPORTED']);

export const GENERATION_SAFE_DRAIN_GALLERY_MESSAGE =
  '当前普通出图正在安全收尾，请在收尾完成后重试。';

export const GENERATION_CONTROL_OPERATIONS = Object.freeze({
  READ_OFFICIAL_GALLERY: 'read_official_gallery',
  EDIT_NEXT_BATCH_DRAFT: 'edit_next_batch_draft',
  CREATE_GALLERY_BATCH: 'create_gallery_batch',
  CONTINUE_EXISTING_GALLERY_BATCH: 'continue_existing_gallery_batch',
  PAUSE: 'pause',
  CANCEL: 'cancel',
  REBUILD: 'rebuild',
  CANCEL_PENDING_REBUILD: 'cancel_pending_rebuild',
  CONTINUE: 'continue',
  START_ORDINARY_BATCH: 'start_ordinary_batch',
  REGISTER_EXTERNAL_ASSET_TABLE: 'register_external_asset_table',
  REPLACE_EXTERNAL_ASSET_TABLE: 'replace_external_asset_table',
  DELETE_PROJECT: 'delete_project',
  MUTATE_ACTIVE_CLAIM_REFERENCE: 'mutate_active_claim_reference',
  MODIFY_FROZEN_SNAPSHOT: 'modify_frozen_snapshot'
});

const RUNNING_CONTROL_PHASES = new Set([
  'waiting-safe-stop',
  'preparing',
  'classifying',
  'queue-ready',
  'dispatching',
  'generating',
  'recovering',
  'recovering-output',
  'attention-required'
]);
const CONTROL_OPERATIONS = new Set(Object.values(GENERATION_CONTROL_OPERATIONS));
const ALWAYS_READABLE = new Set([
  GENERATION_CONTROL_OPERATIONS.READ_OFFICIAL_GALLERY,
  GENERATION_CONTROL_OPERATIONS.EDIT_NEXT_BATCH_DRAFT
]);
const GALLERY_OPERATIONS = new Set([
  GENERATION_CONTROL_OPERATIONS.CREATE_GALLERY_BATCH,
  GENERATION_CONTROL_OPERATIONS.CONTINUE_EXISTING_GALLERY_BATCH
]);
const IDLE_OPERATIONS = new Set([
  ...ALWAYS_READABLE,
  ...GALLERY_OPERATIONS,
  GENERATION_CONTROL_OPERATIONS.START_ORDINARY_BATCH,
  GENERATION_CONTROL_OPERATIONS.REGISTER_EXTERNAL_ASSET_TABLE,
  GENERATION_CONTROL_OPERATIONS.REPLACE_EXTERNAL_ASSET_TABLE,
  GENERATION_CONTROL_OPERATIONS.DELETE_PROJECT
]);
const RUNNING_OPERATIONS = new Set([
  ...ALWAYS_READABLE,
  ...GALLERY_OPERATIONS,
  GENERATION_CONTROL_OPERATIONS.PAUSE,
  GENERATION_CONTROL_OPERATIONS.CANCEL,
  GENERATION_CONTROL_OPERATIONS.REBUILD
]);
const PAUSING_OPERATIONS = new Set([
  ...ALWAYS_READABLE,
  ...GALLERY_OPERATIONS,
  GENERATION_CONTROL_OPERATIONS.CANCEL,
  GENERATION_CONTROL_OPERATIONS.REBUILD
]);
const PAUSED_OPERATIONS = new Set([
  ...PAUSING_OPERATIONS,
  GENERATION_CONTROL_OPERATIONS.CONTINUE
]);
const CANCELLING_OPERATIONS = new Set([
  ...ALWAYS_READABLE,
  GENERATION_CONTROL_OPERATIONS.CONTINUE_EXISTING_GALLERY_BATCH
]);
const UNRESOLVED_BLOCKED_OPERATIONS = new Set([
  ...ALWAYS_READABLE,
  ...GALLERY_OPERATIONS,
  GENERATION_CONTROL_OPERATIONS.START_ORDINARY_BATCH
]);

const allowed = () => Object.freeze({ allowed: true, code: null, message: '' });
const denied = (code, message) => Object.freeze({ allowed: false, code, message });

const controlState = (run) => {
  if (run?.projectIntegrityBlocked === true) return 'project_integrity_blocked';
  if (!run) return 'idle';
  if (TERMINAL_PHASES.has(run.phase)
    && (Number(run.blockedCount ?? 0) > 0
      || Array.isArray(run.quarantinedResults) && run.quarantinedResults.length > 0)) {
    return 'completed_with_blocked';
  }
  if (TERMINAL_PHASES.has(run.phase)) return 'terminal';
  if (run.phase === 'cancelling_rebuild') return 'cancelling_rebuild';
  if (run.phase === 'cancelling') return 'cancelling';
  if (run.desiredState === 'cancelled') {
    return run.postCancelIntent === 'rebuild' && run.pendingRebuildConfig
      ? 'cancelling_rebuild'
      : 'cancelling';
  }
  if (run.phase === 'pausing') return 'pausing';
  if (run.phase === 'paused') return 'paused';
  if (RUNNING_CONTROL_PHASES.has(run.phase)) return 'running';
  return 'unknown';
};

const deniedForOperation = (state, operation) => {
  if (state === 'unknown') {
    return denied(
      'GENERATION_STATE_UNKNOWN',
      '任务状态暂时无法识别；为保护当前项目，当前操作已安全阻止。'
    );
  }
  if (state === 'project_integrity_blocked') {
    return denied(
      'PROJECT_INTEGRITY_BLOCKED',
      '检测到项目正式状态冲突；当前操作已安全阻止。'
    );
  }
  if (state === 'completed_with_blocked'
    && [
      GENERATION_CONTROL_OPERATIONS.REGISTER_EXTERNAL_ASSET_TABLE,
      GENERATION_CONTROL_OPERATIONS.REPLACE_EXTERNAL_ASSET_TABLE,
      GENERATION_CONTROL_OPERATIONS.DELETE_PROJECT
    ].includes(operation)) {
    return denied(
      'UNRESOLVED_QUARANTINE_RESULTS',
      '安全阻断结果尚未处理；解决或明确放弃前禁止替换资产表或删除项目。'
    );
  }
  if (['cancelling', 'cancelling_rebuild'].includes(state)
    && operation === GENERATION_CONTROL_OPERATIONS.CREATE_GALLERY_BATCH) {
    return denied('GALLERY_CREATION_DURING_SAFE_DRAIN', GENERATION_SAFE_DRAIN_GALLERY_MESSAGE);
  }
  if (operation === GENERATION_CONTROL_OPERATIONS.MUTATE_ACTIVE_CLAIM_REFERENCE) {
    return denied(
      'ACTIVE_CLAIM_REFERENCE_PROTECTED',
      '活动 claim 引用受保护，不能删除、改绑或解绑。'
    );
  }
  if (operation === GENERATION_CONTROL_OPERATIONS.MODIFY_FROZEN_SNAPSHOT) {
    return denied('FROZEN_RUN_SNAPSHOT_IMMUTABLE', '旧批次冻结快照不可修改。');
  }
  if (operation === GENERATION_CONTROL_OPERATIONS.CONTINUE) {
    return denied('RUN_NOT_PAUSED', '仅暂停完成后的普通出图任务可以继续。');
  }
  if (operation === GENERATION_CONTROL_OPERATIONS.CANCEL_PENDING_REBUILD) {
    return denied('PENDING_REBUILD_NOT_AVAILABLE', '当前没有可取消的自动重建。');
  }
  if (['cancelling', 'cancelling_rebuild'].includes(state)) {
    return denied(
      'GENERATION_SAFE_DRAIN_IN_PROGRESS',
      '当前普通出图正在安全收尾；请等待收尾完成。'
    );
  }
  return denied('GENERATION_OPERATION_NOT_ALLOWED', '当前普通出图状态不允许此操作。');
};

export const evaluateGenerationOperation = ({ run = null, operation } = {}) => {
  if (!CONTROL_OPERATIONS.has(operation)) {
    return denied('GENERATION_OPERATION_UNKNOWN', '无法识别请求的普通出图操作。');
  }
  const state = controlState(run);
  if (state === 'project_integrity_blocked') {
    return ALWAYS_READABLE.has(operation)
      ? allowed()
      : deniedForOperation(state, operation);
  }
  if (state === 'unknown') {
    return operation === GENERATION_CONTROL_OPERATIONS.READ_OFFICIAL_GALLERY
      ? allowed()
      : deniedForOperation(state, operation);
  }
  const matrix = state === 'running' ? RUNNING_OPERATIONS
    : state === 'pausing' ? PAUSING_OPERATIONS
      : state === 'paused' ? PAUSED_OPERATIONS
        : ['cancelling', 'cancelling_rebuild'].includes(state) ? CANCELLING_OPERATIONS
          : state === 'completed_with_blocked' ? UNRESOLVED_BLOCKED_OPERATIONS
          : IDLE_OPERATIONS;
  if (matrix.has(operation)) return allowed();
  if (state === 'cancelling_rebuild'
    && operation === GENERATION_CONTROL_OPERATIONS.CANCEL_PENDING_REBUILD
    && run?.pendingRebuildConfig) {
    return allowed();
  }
  return deniedForOperation(state, operation);
};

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
