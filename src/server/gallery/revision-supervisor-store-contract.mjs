import { canonicalSha256 } from '../../../engine/scripts/lib/pipeline_runtime.mjs';
import { REVISION_BATCH_ID_PATTERN } from '../../../engine/scripts/lib/image-revision/constants.mjs';

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
export const REVISION_SUPERVISOR_STORE_VERSION = 3;
const SUPERVISOR_KIND = 'gallery-revision-supervisor';
const SUPERVISOR_STATUSES = new Set([
  'queued', 'waiting_idle', 'preparing', 'dispatched', 'active', 'review', 'failed'
]);
const SUPERVISOR_REASONS = new Set([
  'queued', 'project_task_active', 'pipeline_locked', 'earlier_batch_pending',
  'dispatch_backoff', 'dispatch_in_flight', 'controller_accepting', 'controller_active',
  'manual_handoff', 'worker_active', 'worker_recovery_required', 'pending_review',
  'terminal_failed', 'dispatch_retry_exhausted', 'prompt_preparing'
]);
const RECORD_KEYS = Object.freeze([
  'batchId', 'queueFingerprint', 'status', 'reason', 'message', 'createdAt', 'updatedAt',
  'dispatchAttempts', 'dispatchedAt', 'dispatchExpiresAt', 'nextRetryAt', 'lastError',
  'resumeRequested', 'dispatchAttemptId', 'dispatchReceipt', 'controllerAcceptedAt',
  'controllerHeartbeatAt', 'recovery'
]);
const LEGACY_RECORD_KEYS = Object.freeze(RECORD_KEYS.slice(0, 13));
const DISPATCH_ID_PATTERN = /^[a-f0-9]{32}$/u;
const RECOVERY_STATES = new Set([
  'idle', 'pending', 'recovering', 'retry_wait', 'recovered', 'retry_queued', 'blocked',
  'environment_blocked', 'integrity_blocked', 'project_integrity_blocked',
  'no_trusted_image'
]);
const TERMINAL_RECOVERY_OUTCOMES = new Set([
  'recovered', 'integrity_blocked', 'project_integrity_blocked', 'no_trusted_image'
]);
const IMAGE_ID_PATTERN = /^img-[a-f0-9]{64}$/u;
const MAX_RECOVERY_OUTCOMES = 10_000;

export const makeEmptyRevisionSupervisorRecovery = () => ({
  state: 'idle',
  detected: 0,
  recovered: 0,
  retryQueued: 0,
  blocked: 0,
  attempt: 0,
  startedAt: null,
  nextRetryAt: null,
  message: '',
  legacyRecovered: 0,
  legacyBlocked: 0,
  outcomes: {}
});

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, keys) => isObject(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
const isIsoDateTime = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value));
const nullableIsoDateTime = (value) => value === null || isIsoDateTime(value);

export const makeEmptySupervisorStore = () => ({
  version: REVISION_SUPERVISOR_STORE_VERSION,
  kind: SUPERVISOR_KIND,
  updatedAt: new Date(0).toISOString(),
  batches: {}
});

const validRecoveryOutcomes = (value) => isObject(value)
  && Object.keys(value).length <= MAX_RECOVERY_OUTCOMES
  && Object.entries(value).every(([claimKey, outcome]) => (
    SHA256_PATTERN.test(claimKey)
    && isObject(outcome)
    && exactKeys(outcome, ['claimId', 'fingerprint', 'outcome', 'imageId', 'message'])
    && typeof outcome.claimId === 'string'
    && outcome.claimId.length > 0
    && outcome.claimId.length <= 512
    && outcome.claimId.trim() === outcome.claimId
    && !/[\u0000-\u001f\u007f-\u009f]/u.test(outcome.claimId)
    && canonicalSha256({ claimId: outcome.claimId }) === claimKey
    && SHA256_PATTERN.test(outcome.fingerprint)
    && TERMINAL_RECOVERY_OUTCOMES.has(outcome.outcome)
    && IMAGE_ID_PATTERN.test(outcome.imageId)
    && typeof outcome.message === 'string'
    && outcome.message.length <= 500
    && !outcome.message.includes('\0')
  ));

const ledgerSeverityMatchesState = (outcomes, state) => {
  const acceptedStates = Object.values(outcomes).map((entry) => entry.outcome);
  if (acceptedStates.includes('project_integrity_blocked')) {
    return state === 'project_integrity_blocked';
  }
  if (acceptedStates.includes('integrity_blocked')) {
    return ['integrity_blocked', 'project_integrity_blocked'].includes(state);
  }
  if (acceptedStates.includes('no_trusted_image')) {
    return ['no_trusted_image', 'integrity_blocked', 'project_integrity_blocked'].includes(state);
  }
  return true;
};

const validRecovery = (value) => {
  if (!isObject(value)
    || !exactKeys(value, Object.keys(makeEmptyRevisionSupervisorRecovery()))
    || !RECOVERY_STATES.has(value.state)
    || ![
      'detected', 'recovered', 'retryQueued', 'blocked', 'attempt',
      'legacyRecovered', 'legacyBlocked'
    ].every((key) => Number.isSafeInteger(value[key]) && value[key] >= 0)
    || !nullableIsoDateTime(value.startedAt)
    || !nullableIsoDateTime(value.nextRetryAt)
    || typeof value.message !== 'string'
    || value.message.length > 500
    || value.message.includes('\0')
    || !validRecoveryOutcomes(value.outcomes)) return false;
  const accepted = Object.values(value.outcomes);
  const ledgerRecovered = accepted.filter((entry) => entry.outcome === 'recovered').length;
  const ledgerBlocked = accepted.length - ledgerRecovered;
  return value.recovered === value.legacyRecovered + ledgerRecovered
    && value.blocked === value.legacyBlocked + ledgerBlocked
    && value.detected >= value.recovered + value.blocked
    && ledgerSeverityMatchesState(value.outcomes, value.state);
};

const validDispatchReceipt = (value) => value === null || (
  isObject(value)
  && exactKeys(value, [
    'attemptId', 'lane', 'sessionDispatched', 'controllerAccepted', 'dispatchMode', 'recordedAt'
  ])
  && DISPATCH_ID_PATTERN.test(value.attemptId)
  && ['gallery-revision', 'gallery-derivation'].includes(value.lane)
  && typeof value.sessionDispatched === 'boolean'
  && typeof value.controllerAccepted === 'boolean'
  && ['codex-desktop-task', 'managed-controller-mailbox', 'clipboard-fallback']
    .includes(value.dispatchMode)
  && isIsoDateTime(value.recordedAt)
);

const validateRecord = (rawValue, batchId, {
  version = REVISION_SUPERVISOR_STORE_VERSION
} = {}) => {
  const legacy = version === 1;
  const value = legacy ? {
    ...rawValue,
    dispatchAttemptId: null,
    dispatchReceipt: null,
    controllerAcceptedAt: null,
    controllerHeartbeatAt: null,
    recovery: makeEmptyRevisionSupervisorRecovery()
  } : version === 2 ? {
    ...rawValue,
    recovery: {
      ...rawValue.recovery,
      legacyRecovered: rawValue.recovery?.recovered ?? 0,
      legacyBlocked: rawValue.recovery?.blocked ?? 0,
      outcomes: {}
    }
  } : rawValue;
  if (!exactKeys(rawValue, legacy ? LEGACY_RECORD_KEYS : RECORD_KEYS)
    || value.batchId !== batchId
    || !REVISION_BATCH_ID_PATTERN.test(batchId)
    || !SHA256_PATTERN.test(value.queueFingerprint)
    || !SUPERVISOR_STATUSES.has(value.status)
    || !SUPERVISOR_REASONS.has(value.reason)
    || typeof value.message !== 'string'
    || value.message.length > 500
    || value.message.includes('\0')
    || !isIsoDateTime(value.createdAt)
    || !isIsoDateTime(value.updatedAt)
    || !Number.isSafeInteger(value.dispatchAttempts)
    || value.dispatchAttempts < 0
    || value.dispatchAttempts > 10_000
    || !nullableIsoDateTime(value.dispatchedAt)
    || !nullableIsoDateTime(value.dispatchExpiresAt)
    || !nullableIsoDateTime(value.nextRetryAt)
    || typeof value.lastError !== 'string'
    || value.lastError.length > 500
    || value.lastError.includes('\0')
    || typeof value.resumeRequested !== 'boolean'
    || (value.dispatchAttemptId !== null && !DISPATCH_ID_PATTERN.test(value.dispatchAttemptId))
    || !validDispatchReceipt(value.dispatchReceipt)
    || !nullableIsoDateTime(value.controllerAcceptedAt)
    || !nullableIsoDateTime(value.controllerHeartbeatAt)
    || !validRecovery(value.recovery)) {
    throw new Error(`返修 supervisor 批次记录无效：${batchId}`);
  }
  return { ...value };
};

export const validateSupervisorStore = (value) => {
  if (!exactKeys(value, ['version', 'kind', 'updatedAt', 'batches'])
    || ![1, 2, REVISION_SUPERVISOR_STORE_VERSION].includes(value.version)
    || value.kind !== SUPERVISOR_KIND
    || !isIsoDateTime(value.updatedAt)
    || !isObject(value.batches)) {
    throw new Error('返修 supervisor 状态文件无效');
  }
  return {
    ...value,
    version: REVISION_SUPERVISOR_STORE_VERSION,
    batches: Object.fromEntries(
      Object.entries(value.batches).map(([batchId, record]) => [
        batchId,
        validateRecord(record, batchId, { version: value.version })
      ])
    )
  };
};
