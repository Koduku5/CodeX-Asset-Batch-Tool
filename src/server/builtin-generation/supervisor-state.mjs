const RUN_ID_PATTERN = /^builtin-run-[a-f0-9]{32}$/u;
const DISPATCH_ID_PATTERN = /^builtin-dispatch-[a-f0-9]{32}$/u;
const TASK_ID_PATTERN = /^task-[A-Za-z0-9-]{1,80}$/u;

export const BUILTIN_GENERATION_RUN_VERSION = 1;
export const BUILTIN_GENERATION_PHASES = Object.freeze([
  'waiting-safe-stop',
  'preparing',
  'classifying',
  'queue-ready',
  'dispatching',
  'generating',
  'recovering',
  'pausing',
  'paused',
  'attention-required',
  'completed',
  'cancelled'
]);

const PHASES = new Set(BUILTIN_GENERATION_PHASES);
const DESIRED_STATES = new Set(['running', 'paused', 'cancelled']);
const MODES = new Set(['reuse-or-build', 'reclassify-selected']);
const RECORD_KEYS = Object.freeze([
  'version',
  'runId',
  'desiredState',
  'mode',
  'phase',
  'presetConfirmedAt',
  'classificationInvalidatedAt',
  'classificationTaskId',
  'dispatchAttempt',
  'dispatchAttemptId',
  'dispatchStartedAt',
  'recoveryAttempt',
  'nextRetryAt',
  'lastError',
  'createdAt',
  'updatedAt'
]);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, keys) => isObject(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
const isTime = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value));
const nullableTime = (value) => value === null || isTime(value);
const cleanError = (value) => String(value ?? '')
  .replace(/[\u0000-\u001f\u007f]/gu, ' ')
  .trim()
  .slice(0, 500);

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
  phase: mode === 'reclassify-selected' ? 'waiting-safe-stop' : 'preparing',
  presetConfirmedAt,
  classificationInvalidatedAt: null,
  classificationTaskId: null,
  dispatchAttempt: 0,
  dispatchAttemptId: null,
  dispatchStartedAt: null,
  recoveryAttempt: 0,
  nextRetryAt: null,
  lastError: '',
  createdAt: now,
  updatedAt: now
});

export const validateBuiltinGenerationRun = (value) => {
  if (!exactKeys(value, RECORD_KEYS)
    || value.version !== BUILTIN_GENERATION_RUN_VERSION
    || !RUN_ID_PATTERN.test(value.runId)
    || !DESIRED_STATES.has(value.desiredState)
    || !MODES.has(value.mode)
    || !PHASES.has(value.phase)
    || !isTime(value.presetConfirmedAt)
    || !nullableTime(value.classificationInvalidatedAt)
    || !(value.classificationTaskId === null || TASK_ID_PATTERN.test(value.classificationTaskId))
    || !Number.isSafeInteger(value.dispatchAttempt)
    || value.dispatchAttempt < 0
    || value.dispatchAttempt > 1_000_000
    || !(value.dispatchAttemptId === null || DISPATCH_ID_PATTERN.test(value.dispatchAttemptId))
    || !nullableTime(value.dispatchStartedAt)
    || !Number.isSafeInteger(value.recoveryAttempt)
    || value.recoveryAttempt < 0
    || value.recoveryAttempt > 1_000_000
    || !nullableTime(value.nextRetryAt)
    || typeof value.lastError !== 'string'
    || value.lastError.length > 500
    || value.lastError.includes('\0')
    || !isTime(value.createdAt)
    || !isTime(value.updatedAt)) {
    throw new Error('内置出图 supervisor 状态无效');
  }
  return { ...value };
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
