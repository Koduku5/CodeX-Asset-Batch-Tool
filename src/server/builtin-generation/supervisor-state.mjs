import { validatePendingRebuildConfig } from './pending-rebuild-config-contract.mjs';
import { validateQuarantinedResults } from './quarantined-result-contract.mjs';

const RUN_ID_PATTERN = /^builtin-run-[a-f0-9]{32}$/u;
const DISPATCH_ID_PATTERN = /^builtin-dispatch-[a-f0-9]{32}$/u;
const TASK_ID_PATTERN = /^task-[A-Za-z0-9-]{1,80}$/u;

export const BUILTIN_GENERATION_RUN_VERSION = 4;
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
  'cancelling_rebuild',
  'pausing',
  'paused',
  'attention-required',
  'completed',
  'completed_with_failures',
  'completed_with_blocked',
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
  'controlRevision',
  'desiredState',
  'mode',
  'intent',
  'postCancelIntent',
  'phase',
  'presetConfirmedAt',
  'quarantinedResults',
  'blockedCount',
  'projectIntegrityBlocked',
  'pendingRebuildConfig',
  'pendingRebuildPreparation',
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
const PRE_CONTROL_V4_RECORD_KEYS = Object.freeze(RECORD_KEYS.filter(
  (key) => key !== 'controlRevision'
));
const PRE_REBUILD_PREPARATION_V4_RECORD_KEYS = Object.freeze(RECORD_KEYS.filter(
  (key) => key !== 'pendingRebuildPreparation'
));
const PRE_CONTROL_AND_REBUILD_PREPARATION_V4_RECORD_KEYS = Object.freeze(
  PRE_CONTROL_V4_RECORD_KEYS.filter(
  (key) => key !== 'pendingRebuildPreparation'
  )
);
const V3_RECORD_KEYS = Object.freeze([
  'version', 'runId', 'desiredState', 'mode', 'intent', 'postCancelIntent', 'phase',
  'presetConfirmedAt', 'pendingPresetConfirmedAt', 'classificationInvalidatedAt',
  'classificationTaskId', 'dispatchAttempt', 'dispatchAttemptId', 'dispatchStartedAt',
  'recoveryAttempt', 'nextRetryAt', 'lastError', 'persistenceRecovery', 'cancellation',
  'sessionTermination', 'createdAt', 'updatedAt'
]);
const V2_RECORD_KEYS = V3_RECORD_KEYS.filter((key) => ![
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
const REBUILD_PREPARATION_KEYS = Object.freeze([
  'version', 'pendingRunId', 'confirmedAt', 'requestedAt', 'deadlineAt'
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
const hasFixedCancellationDeadline = (startedAt, deadlineAt) => (
  isTime(startedAt)
  && isTime(deadlineAt)
  && Date.parse(deadlineAt) - Date.parse(startedAt) === 60_000
);

const validatePendingRebuildPreparation = (value) => {
  if (!exactKeys(value, REBUILD_PREPARATION_KEYS)
    || value.version !== 1
    || !RUN_ID_PATTERN.test(value.pendingRunId)
    || !isTime(value.confirmedAt)
    || !hasFixedCancellationDeadline(value.requestedAt, value.deadlineAt)) {
    throw new Error('内置出图自动重建快照准备状态无效');
  }
  return { ...value };
};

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
  const clockPresent = value.startedAt !== null || value.deadlineAt !== null;
  if ((clockPresent && !hasFixedCancellationDeadline(value.startedAt, value.deadlineAt))
    || (value.state !== 'idle' && !clockPresent)
    || (value.state === 'completed') !== (value.completedAt !== null)) {
    throw new Error('内置出图取消收尾固定 deadline 无效');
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
  now,
  controlRevision = 0
}) => ({
  version: BUILTIN_GENERATION_RUN_VERSION,
  runId,
  controlRevision,
  desiredState: 'running',
  mode,
  intent: mode === 'reclassify-selected' ? 'rebuild' : 'incremental',
  postCancelIntent: 'none',
  phase: mode === 'reclassify-selected' ? 'waiting-safe-stop' : 'preparing',
  presetConfirmedAt,
  quarantinedResults: [],
  blockedCount: 0,
  projectIntegrityBlocked: false,
  pendingRebuildConfig: null,
  pendingRebuildPreparation: null,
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
  const v3 = v2?.version === 2 && exactKeys(v2, V2_RECORD_KEYS)
    ? {
        ...v2,
        version: 3,
        intent: v2.mode === 'reclassify-selected' ? 'rebuild' : 'incremental',
        postCancelIntent: 'none',
        pendingPresetConfirmedAt: null,
        cancellation: emptyCancellation(),
        sessionTermination: emptySessionTermination()
      }
    : v2;
  let compatible = v3?.version === 3 && exactKeys(v3, V3_RECORD_KEYS)
    ? (() => {
        const unsafeLegacyRebuild = v3.postCancelIntent === 'rebuild'
          || v3.pendingPresetConfirmedAt !== null;
        const {
          pendingPresetConfirmedAt: _pendingPresetConfirmedAt,
          ...legacy
        } = v3;
        return {
          ...legacy,
          version: BUILTIN_GENERATION_RUN_VERSION,
          postCancelIntent: unsafeLegacyRebuild ? 'none' : v3.postCancelIntent,
          quarantinedResults: [],
          blockedCount: 0,
          projectIntegrityBlocked: false,
          pendingRebuildConfig: null,
          cancellation: unsafeLegacyRebuild
            ? {
                ...v3.cancellation,
                message: '旧版自动重建缺少不可变配置与候选快照，已安全取消自动重建；旧队列仍按取消请求收尾。'
              }
            : v3.cancellation
        };
      })()
    : v3;
  if (compatible?.version === BUILTIN_GENERATION_RUN_VERSION
    && exactKeys(compatible, PRE_CONTROL_AND_REBUILD_PREPARATION_V4_RECORD_KEYS)) {
    compatible = { ...compatible, controlRevision: 0, pendingRebuildPreparation: null };
  } else if (compatible?.version === BUILTIN_GENERATION_RUN_VERSION
    && exactKeys(compatible, PRE_CONTROL_V4_RECORD_KEYS)) {
    compatible = { ...compatible, controlRevision: 0 };
  } else if (compatible?.version === BUILTIN_GENERATION_RUN_VERSION
    && exactKeys(compatible, PRE_REBUILD_PREPARATION_V4_RECORD_KEYS)) {
    compatible = { ...compatible, pendingRebuildPreparation: null };
  }
  if (compatible?.phase === 'cancelled' && compatible.postCancelIntent === 'rebuild'
    && compatible.pendingRebuildConfig !== null) {
    compatible = { ...compatible, phase: 'cancelling_rebuild' };
  }
  if (!exactKeys(compatible, RECORD_KEYS)
    || compatible.version !== BUILTIN_GENERATION_RUN_VERSION
    || !RUN_ID_PATTERN.test(compatible.runId)
    || !Number.isSafeInteger(compatible.controlRevision)
    || compatible.controlRevision < 0
    || !DESIRED_STATES.has(compatible.desiredState)
    || !MODES.has(compatible.mode)
    || !INTENTS.has(compatible.intent)
    || !POST_CANCEL_INTENTS.has(compatible.postCancelIntent)
    || !PHASES.has(compatible.phase)
    || !isTime(compatible.presetConfirmedAt)
    || !Number.isSafeInteger(compatible.blockedCount)
    || compatible.blockedCount < 0
    || compatible.blockedCount > 50_000
    || typeof compatible.projectIntegrityBlocked !== 'boolean'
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
  const quarantinedResults = validateQuarantinedResults(compatible.quarantinedResults);
  if (compatible.blockedCount !== quarantinedResults.length) {
    throw new Error('内置出图 supervisor 阻断数量与隔离结果不一致');
  }
  const pendingRebuildConfig = compatible.pendingRebuildConfig === null
    ? null
    : validatePendingRebuildConfig(compatible.pendingRebuildConfig);
  const pendingRebuildPreparation = compatible.pendingRebuildPreparation === null
    ? null
    : validatePendingRebuildPreparation(compatible.pendingRebuildPreparation);
  if ((compatible.postCancelIntent === 'rebuild')
      !== (pendingRebuildConfig !== null || pendingRebuildPreparation !== null)
    || (pendingRebuildConfig !== null && pendingRebuildPreparation !== null)
    || (pendingRebuildConfig !== null
      && (compatible.desiredState !== 'cancelled'
        || pendingRebuildConfig.pendingRunId === compatible.runId))
    || (pendingRebuildPreparation !== null
      && (compatible.desiredState !== 'cancelled'
        || !['cancelling_rebuild', 'attention-required'].includes(compatible.phase)
        || pendingRebuildPreparation.pendingRunId === compatible.runId))) {
    throw new Error('内置出图 supervisor 自动重建意图与冻结配置不一致');
  }
  const cancellation = validateCancellation(compatible.cancellation);
  const sessionTermination = validateSessionTermination(compatible.sessionTermination);
  if (cancellation.startedAt !== null
    && (sessionTermination.requestedAt !== cancellation.startedAt
      || sessionTermination.deadlineAt !== cancellation.deadlineAt)) {
    throw new Error('内置出图取消与旧 execution 收尾 deadline 不一致');
  }
  if (pendingRebuildPreparation !== null
    && (pendingRebuildPreparation.requestedAt !== cancellation.startedAt
      || pendingRebuildPreparation.deadlineAt !== cancellation.deadlineAt)) {
    throw new Error('内置出图 rebuild 快照准备与取消 deadline 不一致');
  }
  return {
    ...compatible,
    quarantinedResults,
    pendingRebuildConfig,
    pendingRebuildPreparation,
    persistenceRecovery: validatePersistenceRecovery(compatible.persistenceRecovery),
    cancellation,
    sessionTermination
  };
};

export const updateBuiltinGenerationRun = (run, changes, now) => validateBuiltinGenerationRun({
  ...run,
  ...changes,
  ...(changes.lastError === undefined ? {} : { lastError: cleanError(changes.lastError) }),
  updatedAt: now
});

export const nextBuiltinGenerationControlRevision = (run) => {
  if (!Number.isSafeInteger(run?.controlRevision)
    || run.controlRevision < 0
    || run.controlRevision >= Number.MAX_SAFE_INTEGER) {
    throw new Error('内置出图控制修订号已耗尽或无效');
  }
  return run.controlRevision + 1;
};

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
