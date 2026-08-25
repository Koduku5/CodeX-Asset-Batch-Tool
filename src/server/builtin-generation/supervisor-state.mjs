const RUN_ID_PATTERN = /^builtin-run-[a-f0-9]{32}$/u;
const DISPATCH_ID_PATTERN = /^builtin-dispatch-[a-f0-9]{32}$/u;
const TASK_ID_PATTERN = /^task-[A-Za-z0-9-]{1,80}$/u;

export const BUILTIN_GENERATION_RUN_VERSION = 3;
export const BUILTIN_GENERATION_PHASES = Object.freeze([
  'waiting-safe-stop',
  'preparing',
  'classifying',
  'queue-ready',
  'dispatching',
  'generating',
  'recovering',
  'recovering-output',
  'cancelling',
  'pausing',
  'paused',
  'attention-required',
  'completed',
  'cancelled'
]);

const PHASES = new Set(BUILTIN_GENERATION_PHASES);
const DESIRED_STATES = new Set(['running', 'paused', 'cancelled']);
const MODES = new Set(['reuse-or-build', 'reclassify-selected']);
const INTENTS = new Set(['incremental', 'rebuild']);
const POST_CANCEL_INTENTS = new Set(['none', 'rebuild']);
const RECORD_KEYS = Object.freeze([
  'version',
  'runId',
  'desiredState',
  'mode',
  'intent',
  'postCancelIntent',
  'phase',
  'presetConfirmedAt',
  'pendingPresetConfirmedAt',
  'classificationInvalidatedAt',
  'classificationTaskId',
  'dispatchAttempt',
  'dispatchAttemptId',
  'dispatchStartedAt',
  'recoveryAttempt',
  'nextRetryAt',
  'lastError',
  'persistenceRecovery',
  'cancellation',
  'sessionTermination',
  'createdAt',
  'updatedAt'
]);
const V2_RECORD_KEYS = RECORD_KEYS.filter((key) => ![
  'intent', 'postCancelIntent', 'pendingPresetConfirmedAt', 'cancellation', 'sessionTermination'
].includes(key));
const V1_RECORD_KEYS = V2_RECORD_KEYS.filter((key) => key !== 'persistenceRecovery');
const RECOVERY_STATES = new Set([
  'idle', 'pending', 'recovering', 'retry_wait', 'recovered', 'retry_queued', 'blocked'
]);
const RECOVERY_KEYS = Object.freeze([
  'state', 'attempt', 'detected', 'recovered', 'retryQueued', 'blocked',
  'startedAt', 'nextRetryAt', 'message'
]);
const CANCELLATION_STATES = new Set(['idle', 'requested', 'draining', 'completed', 'blocked']);
const CANCELLATION_KEYS = Object.freeze([
  'state', 'startedAt', 'deadlineAt', 'completedAt', 'active', 'recovered',
  'retryQueued', 'blocked', 'message'
]);
const SESSION_TERMINATION_STATES = new Set([
  'idle', 'stop_requested', 'draining', 'acknowledged', 'isolated', 'blocked'
]);
const SESSION_TERMINATION_KEYS = Object.freeze([
  'state', 'executionId', 'requestedAt', 'deadlineAt', 'acknowledgedAt',
  'activeClaims', 'message'
]);
const EXECUTION_ID_PATTERN = /^execution-[a-f0-9]{32}$/u;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, keys) => isObject(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
const isTime = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value));
const nullableTime = (value) => value === null || isTime(value);
const cleanError = (value) => String(value ?? '')
  .replace(/[\u0000-\u001f\u007f]/gu, ' ')
  .trim()
  .slice(0, 500);

export const emptyPersistenceRecovery = () => ({
  state: 'idle',
  attempt: 0,
  detected: 0,
  recovered: 0,
  retryQueued: 0,
  blocked: 0,
  startedAt: null,
  nextRetryAt: null,
  message: ''
});

export const emptyCancellation = () => ({
  state: 'idle',
  startedAt: null,
  deadlineAt: null,
  completedAt: null,
  active: 0,
  recovered: 0,
  retryQueued: 0,
  blocked: 0,
  message: ''
});

export const emptySessionTermination = () => ({
  state: 'idle',
  executionId: null,
  requestedAt: null,
  deadlineAt: null,
  acknowledgedAt: null,
  activeClaims: 0,
  message: ''
});

const validatePersistenceRecovery = (value) => {
  if (!exactKeys(value, RECOVERY_KEYS)
    || !RECOVERY_STATES.has(value.state)
    || !['attempt', 'detected', 'recovered', 'retryQueued', 'blocked'].every((key) => (
      Number.isSafeInteger(value[key]) && value[key] >= 0 && value[key] <= 1_000_000
    ))
    || !nullableTime(value.startedAt)
    || !nullableTime(value.nextRetryAt)
    || typeof value.message !== 'string'
    || value.message.length > 500
    || value.message.includes('\0')) {
    throw new Error('内置出图落库恢复状态无效');
  }
  return { ...value };
};

const validateCancellation = (value) => {
  if (!exactKeys(value, CANCELLATION_KEYS)
    || !CANCELLATION_STATES.has(value.state)
    || !nullableTime(value.startedAt)
    || !nullableTime(value.deadlineAt)
    || !nullableTime(value.completedAt)
    || !['active', 'recovered', 'retryQueued', 'blocked'].every((key) => (
      Number.isSafeInteger(value[key]) && value[key] >= 0 && value[key] <= 1_000_000
    ))
    || typeof value.message !== 'string' || value.message.length > 500 || value.message.includes('\0')) {
    throw new Error('内置出图取消收尾状态无效');
  }
  return { ...value };
};

const validateSessionTermination = (value) => {
  if (!exactKeys(value, SESSION_TERMINATION_KEYS)
    || !SESSION_TERMINATION_STATES.has(value.state)
    || !(value.executionId === null || EXECUTION_ID_PATTERN.test(value.executionId))
    || !nullableTime(value.requestedAt)
    || !nullableTime(value.deadlineAt)
    || !nullableTime(value.acknowledgedAt)
    || !Number.isSafeInteger(value.activeClaims) || value.activeClaims < 0 || value.activeClaims > 1_000_000
    || typeof value.message !== 'string' || value.message.length > 500 || value.message.includes('\0')) {
    throw new Error('内置出图会话终止状态无效');
  }
  return { ...value };
};

export const createBuiltinGenerationRun = ({
  runId,
  mode,
  presetConfirmedAt,
  now
}) => ({
  version: BUILTIN_GENERATION_RUN_VERSION,
  runId,
  desiredState: 'running',
  mode,
  intent: mode === 'reclassify-selected' ? 'rebuild' : 'incremental',
  postCancelIntent: 'none',
  phase: mode === 'reclassify-selected' ? 'waiting-safe-stop' : 'preparing',
  presetConfirmedAt,
  pendingPresetConfirmedAt: null,
  classificationInvalidatedAt: null,
  classificationTaskId: null,
  dispatchAttempt: 0,
  dispatchAttemptId: null,
  dispatchStartedAt: null,
  recoveryAttempt: 0,
  nextRetryAt: null,
  lastError: '',
  persistenceRecovery: emptyPersistenceRecovery(),
  cancellation: emptyCancellation(),
  sessionTermination: emptySessionTermination(),
  createdAt: now,
  updatedAt: now
});

export const validateBuiltinGenerationRun = (value) => {
  const v2 = value?.version === 1 && exactKeys(value, V1_RECORD_KEYS)
    ? { ...value, version: 2, persistenceRecovery: emptyPersistenceRecovery() }
    : value;
  const compatible = v2?.version === 2 && exactKeys(v2, V2_RECORD_KEYS)
    ? {
        ...v2,
        version: BUILTIN_GENERATION_RUN_VERSION,
        intent: v2.mode === 'reclassify-selected' ? 'rebuild' : 'incremental',
        postCancelIntent: 'none',
        pendingPresetConfirmedAt: null,
        cancellation: emptyCancellation(),
        sessionTermination: emptySessionTermination()
      }
    : v2;
  if (!exactKeys(compatible, RECORD_KEYS)
    || compatible.version !== BUILTIN_GENERATION_RUN_VERSION
    || !RUN_ID_PATTERN.test(compatible.runId)
    || !DESIRED_STATES.has(compatible.desiredState)
    || !MODES.has(compatible.mode)
    || !INTENTS.has(compatible.intent)
    || !POST_CANCEL_INTENTS.has(compatible.postCancelIntent)
    || !PHASES.has(compatible.phase)
    || !isTime(compatible.presetConfirmedAt)
    || !nullableTime(compatible.pendingPresetConfirmedAt)
    || !nullableTime(compatible.classificationInvalidatedAt)
    || !(compatible.classificationTaskId === null || TASK_ID_PATTERN.test(compatible.classificationTaskId))
    || !Number.isSafeInteger(compatible.dispatchAttempt)
    || compatible.dispatchAttempt < 0
    || compatible.dispatchAttempt > 1_000_000
    || !(compatible.dispatchAttemptId === null || DISPATCH_ID_PATTERN.test(compatible.dispatchAttemptId))
    || !nullableTime(compatible.dispatchStartedAt)
    || !Number.isSafeInteger(compatible.recoveryAttempt)
    || compatible.recoveryAttempt < 0
    || compatible.recoveryAttempt > 1_000_000
    || !nullableTime(compatible.nextRetryAt)
    || typeof compatible.lastError !== 'string'
    || compatible.lastError.length > 500
    || compatible.lastError.includes('\0')
    || !isTime(compatible.createdAt)
    || !isTime(compatible.updatedAt)) {
    throw new Error('内置出图 supervisor 状态无效');
  }
  return {
    ...compatible,
    persistenceRecovery: validatePersistenceRecovery(compatible.persistenceRecovery),
    cancellation: validateCancellation(compatible.cancellation),
    sessionTermination: validateSessionTermination(compatible.sessionTermination)
  };
};

export const updateBuiltinGenerationRun = (run, changes, now) => validateBuiltinGenerationRun({
  ...run,
  ...changes,
  ...(changes.lastError === undefined ? {} : { lastError: cleanError(changes.lastError) }),
  updatedAt: now
});

export const retryDelayMs = (attempt, { baseMs = 5_000, maxMs = 120_000 } = {}) => {
  const exponent = Math.max(0, Math.min(20, Number(attempt) - 1));
  return Math.min(maxMs, baseMs * (2 ** exponent));
};

export const nextRetryTime = (nowDate, attempt, {
  jitterRatio = 0.1,
  random = Math.random,
  ...delayOptions
} = {}) => {
  const baseDelay = retryDelayMs(attempt, delayOptions);
  const ratio = Number.isFinite(jitterRatio) ? Math.max(0, Math.min(0.5, jitterRatio)) : 0.1;
  const sample = typeof random === 'function' ? Number(random()) : 0.5;
  const normalizedSample = Number.isFinite(sample) ? Math.max(0, Math.min(1, sample)) : 0.5;
  const jitteredDelay = Math.round(baseDelay * (1 - ratio + (2 * ratio * normalizedSample)));
  return new Date(nowDate.getTime() + jitteredDelay).toISOString();
};

export const makeRunId = (uuid) => `builtin-run-${String(uuid).replaceAll('-', '')}`;
export const makeDispatchAttemptId = (uuid) => `builtin-dispatch-${String(uuid).replaceAll('-', '')}`;
