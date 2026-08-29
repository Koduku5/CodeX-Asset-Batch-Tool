import { canonicalSha256 } from '../../../engine/scripts/lib/pipeline_runtime.mjs';
import {
  MAX_IMAGE_REVISION_ATTEMPTS,
  REVISION_BATCH_ID_PATTERN
} from '../../../engine/scripts/lib/image-revision/constants.mjs';
import {
  ACTIVE_REVISION_STATUSES,
  assertProgressMatchesQueueItem
} from '../../../engine/scripts/lib/image-revision/progress-contracts.mjs';
import {
  galleryLaneForOperation
} from '../../shared/gallery-batch-contract.mjs';

const ACTIVE_REVISION_STATUS_SET = new Set(ACTIVE_REVISION_STATUSES);

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
export const REVISION_SUPERVISOR_STORE_VERSION = 3;
const SUPERVISOR_VERSION = REVISION_SUPERVISOR_STORE_VERSION;
const SUPERVISOR_KIND = 'gallery-revision-supervisor';
const SUPERVISOR_STATUSES = new Set([
  'queued',
  'waiting_idle',
  'preparing',
  'dispatched',
  'active',
  'review',
  'failed'
]);
const SUPERVISOR_REASONS = new Set([
  'queued',
  'project_task_active',
  'pipeline_locked',
  'earlier_batch_pending',
  'dispatch_backoff',
  'dispatch_in_flight',
  'controller_accepting',
  'controller_active',
  'manual_handoff',
  'worker_active',
  'worker_recovery_required',
  'pending_review',
  'terminal_failed',
  'dispatch_retry_exhausted',
  'prompt_preparing'
]);
const RECORD_KEYS = Object.freeze([
  'batchId',
  'queueFingerprint',
  'status',
  'reason',
  'message',
  'createdAt',
  'updatedAt',
  'dispatchAttempts',
  'dispatchedAt',
  'dispatchExpiresAt',
  'nextRetryAt',
  'lastError',
  'resumeRequested',
  'dispatchAttemptId',
  'dispatchReceipt',
  'controllerAcceptedAt',
  'controllerHeartbeatAt',
  'recovery'
]);
const LEGACY_RECORD_KEYS = Object.freeze(RECORD_KEYS.slice(0, 13));
const DISPATCH_ID_PATTERN = /^[a-f0-9]{32}$/u;
const RECOVERY_STATES = new Set([
  'idle', 'pending', 'recovering', 'retry_wait', 'recovered', 'retry_queued', 'blocked',
  'environment_blocked', 'integrity_blocked', 'project_integrity_blocked',
  'no_trusted_image'
]);
const TERMINAL_RECOVERY_OUTCOMES = new Set([
  'recovered',
  'integrity_blocked',
  'project_integrity_blocked',
  'no_trusted_image'
]);
const IMAGE_ID_PATTERN = /^img-[a-f0-9]{64}$/u;
const MAX_RECOVERY_OUTCOMES = 10_000;
const emptyRecovery = () => ({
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
const iso = (date) => date.toISOString();

export const makeEmptySupervisorStore = () => ({
  version: SUPERVISOR_VERSION,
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
    || !exactKeys(value, Object.keys(emptyRecovery()))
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
const validateRecord = (rawValue, batchId, { version = SUPERVISOR_VERSION } = {}) => {
  const legacy = version === 1;
  const value = legacy ? {
    ...rawValue,
    dispatchAttemptId: null,
    dispatchReceipt: null,
    controllerAcceptedAt: null,
    controllerHeartbeatAt: null,
    recovery: emptyRecovery()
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
    || ![1, 2, SUPERVISOR_VERSION].includes(value.version)
    || value.kind !== SUPERVISOR_KIND
    || !isIsoDateTime(value.updatedAt)
    || !isObject(value.batches)) {
    throw new Error('返修 supervisor 状态文件无效');
  }
  return {
    ...value,
    version: SUPERVISOR_VERSION,
    batches: Object.fromEntries(
      Object.entries(value.batches).map(([batchId, record]) => [
        batchId,
        validateRecord(record, batchId, { version: value.version })
      ])
    )
  };
};

const recordFingerprint = (items) => canonicalSha256(items.map((item) => ({
  batchId: item.batchId,
  imageId: item.imageId,
  inputFingerprint: item.inputFingerprint,
  createdAt: item.createdAt
})));

export const summarizeRevisionBatches = (queue, progress) => {
  const itemById = new Map(queue.items.map((item) => [item.imageId, item]));
  const activeStates = [];
  for (const [imageId, state] of Object.entries(progress.items)) {
    const item = itemById.get(imageId);
    if (!item) throw new Error(`图片返修进度引用了队列外任务：${imageId}`);
    assertProgressMatchesQueueItem(state, item);
    if (ACTIVE_REVISION_STATUS_SET.has(state.status)) activeStates.push({ item, state });
  }
  const groups = new Map();
  for (const item of queue.items) {
    if (!groups.has(item.batchId)) groups.set(item.batchId, { batchId: item.batchId, items: [] });
    groups.get(item.batchId).items.push(item);
  }
  for (const group of groups.values()) {
    const counts = { pending: 0, active: 0, completed: 0, retryableFailed: 0, failed: 0 };
    let preparing = 0;
    let preparationFailed = 0;
    let lastActivityAt = null;
    let lastActivityTime = Number.NEGATIVE_INFINITY;
    let createdAt = null;
    const activeStatesForGroup = [];
    for (const item of group.items) {
      const state = progress.items[item.imageId];
      const activityTime = state?.updatedAt ? Date.parse(state.updatedAt) : Number.NEGATIVE_INFINITY;
      if (activityTime > lastActivityTime) {
        lastActivityTime = activityTime;
        lastActivityAt = state.updatedAt;
      }
      if (createdAt === null || item.createdAt < createdAt) createdAt = item.createdAt;
      if (!state && item.operation === 'prompt_redraw' && item.preparation?.status === 'preparing') {
        counts.pending += 1;
        preparing += 1;
      } else if (!state && item.operation === 'prompt_redraw' && item.preparation?.status === 'preparation_failed') {
        counts.failed += 1;
        preparationFailed += 1;
      } else if (!state) counts.pending += 1;
      else if (ACTIVE_REVISION_STATUS_SET.has(state.status)) {
        counts.active += 1;
        activeStatesForGroup.push({ item, state });
      } else if (state.status === 'completed') counts.completed += 1;
      else if (state.status === 'failed'
        && !state.terminal
        && state.attempts < MAX_IMAGE_REVISION_ATTEMPTS) counts.retryableFailed += 1;
      else counts.failed += 1;
    }
    group.counts = counts;
    group.preparing = preparing;
    group.preparationFailed = preparationFailed;
    group.kind = group.items.every((item) => ['derivation', 'derivation_revision'].includes(item.operation))
      ? 'derivation'
      : group.items.every((item) => item.operation === 'prompt_redraw')
        ? 'prompt_redraw'
        : 'revision';
    group.activeState = activeStatesForGroup[0] ?? null;
    group.activeStates = activeStatesForGroup;
    group.lastActivityAt = lastActivityAt;
    group.createdAt = createdAt;
    group.queueFingerprint = recordFingerprint(group.items);
    group.executable = counts.pending - preparing + counts.retryableFailed + counts.active > 0;
    group.terminal = counts.completed + counts.failed === group.items.length;
  }
  return { groups: [...groups.values()], active: activeStates[0] ?? null, activeStates };
};

const initialRecord = (group, nowText) => ({
  batchId: group.batchId,
  queueFingerprint: group.queueFingerprint,
  status: 'queued',
  reason: 'queued',
  message: '返修批次已入队',
  createdAt: group.createdAt,
  updatedAt: nowText,
  dispatchAttempts: 0,
  dispatchedAt: null,
  dispatchExpiresAt: null,
  nextRetryAt: null,
  lastError: '',
  resumeRequested: false,
  dispatchAttemptId: null,
  dispatchReceipt: null,
  controllerAcceptedAt: null,
  controllerHeartbeatAt: null,
  recovery: emptyRecovery()
});

const updatePhase = (record, status, reason, message, nowText) => {
  if (record.status !== status || record.reason !== reason || record.message !== message) {
    record.status = status;
    record.reason = reason;
    record.message = message;
    record.updatedAt = nowText;
  }
};

const dispatchState = (group, record) => {
  if (['pending', 'recovering', 'retry_wait'].includes(record.recovery.state)) {
    return 'recovering_output';
  }
  if (record.recovery.state === 'blocked') return 'blocked';
  if (group.counts.active > 0) return 'worker_active';
  if (record.reason === 'controller_active') return 'controller_active';
  if (record.reason === 'dispatch_backoff') return 'dispatch_backoff';
  if (record.status === 'failed') return 'failed';
  if (record.status === 'review') return 'review';
  if (record.status === 'waiting_idle' && record.reason !== 'dispatch_backoff') return 'blocked';
  if (record.reason === 'dispatch_in_flight') return 'dispatch_in_flight';
  if (record.dispatchReceipt?.sessionDispatched) return 'controller_accepting';
  return 'queued';
};

export const deriveGalleryRuntimeStatus = ({ group, record }) => {
  const recoveryState = record?.recovery?.state ?? 'idle';
  if (recoveryState === 'retry_wait') return 'retry_wait';
  if (['pending', 'recovering'].includes(recoveryState)) return 'recovering_output';
  if (['integrity_blocked', 'project_integrity_blocked', 'no_trusted_image']
    .includes(recoveryState)) return 'integrity_blocked';
  if (['blocked', 'environment_blocked'].includes(recoveryState)) {
    return 'environment_blocked';
  }
  if (group.terminal || ['review', 'failed'].includes(record.status)) {
    if (group.terminal && group.counts.failed === 0) return 'completed';
    if (group.terminal || record.status === 'review') return 'completed_with_failures';
    return 'environment_blocked';
  }
  if (group.counts.active > 0 || record.status === 'active') return 'worker_active';
  if (record.status === 'dispatched'
    || ['dispatch_in_flight', 'controller_accepting', 'controller_active']
      .includes(record.reason)) return 'turn_starting';
  if (record.reason === 'dispatch_backoff') return 'retry_wait';
  if (record.status === 'waiting_idle') return 'awaiting_capacity';
  return 'queued';
};

const publicStatus = (projectId, group, record, { canDispatch = false, canRedispatch = false } = {}) => {
  const {
    outcomes: _internalOutcomes,
    legacyRecovered: _internalLegacyRecovered,
    legacyBlocked: _internalLegacyBlocked,
    ...publicRecovery
  } = record.recovery;
  return {
    version: 2,
    projectId,
    batchId: group.batchId,
    kind: group.kind,
    lane: galleryLaneForOperation(group.kind),
    status: record.status,
    runtimeStatus: deriveGalleryRuntimeStatus({ group, record }),
    reason: record.reason,
    message: record.message,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    nextRetryAt: record.nextRetryAt,
    dispatchAttempts: record.dispatchAttempts,
    dispatchAttemptId: record.dispatchAttemptId,
    dispatchState: dispatchState(group, record),
    recovery: publicRecovery,
    projectIntegrityBlocked: record.recovery.state === 'project_integrity_blocked',
    canDispatch,
    canRedispatch,
    canRetryPreparation: group.preparationFailed > 0,
    preparationFailed: group.preparationFailed,
    pending: group.counts.pending + group.counts.retryableFailed,
    active: group.counts.active,
    completed: group.counts.completed,
    failed: group.counts.failed,
    total: group.items.length
  };
};

const safeErrorText = (value) => String(value ?? '')
  .replace(/[\u0000-\u001f\u007f]/gu, ' ')
  .trim()
  .slice(0, 500);

export function createRevisionSupervisorReconciler({
  maxDispatchAttempts,
  activeRedispatchMs,
  dispatchLeaseMs,
  retryBaseMs
}) {
  return ({
    projectId,
    summaries,
    store,
    lock,
    projectBusy,
    laneAllowed = { revision: false, derivation: false },
    ownedExecutionIds = new Set(),
    controllerHeartbeats = new Map(),
    nowDate
  }) => {
    const nowText = iso(nowDate);
    for (const group of summaries.groups) {
      const existing = store.batches[group.batchId];
      if (!existing) store.batches[group.batchId] = initialRecord(group, nowText);
      else if (existing.queueFingerprint !== group.queueFingerprint) {
        throw new Error(`返修批次队列指纹已变化：${group.batchId}`);
      }
    }

    const dispatchExhausted = (group) => {
      const record = store.batches[group.batchId];
      return record.dispatchAttempts >= maxDispatchAttempts
        && record.dispatchExpiresAt
        && Date.parse(record.dispatchExpiresAt) <= nowDate.getTime();
    };
    const statuses = [];
    for (const group of summaries.groups) {
      const record = store.batches[group.batchId];
      const batchLabel = group.kind === 'derivation'
        ? '衍生批次'
        : group.kind === 'prompt_redraw' ? 'Prompt 重绘批次' : '返修批次';
      const lane = group.kind === 'derivation' ? 'derivation' : 'revision';
      const allowed = laneAllowed[lane] === true;
      const executionId = `execution-${group.batchId.slice('rev-batch-'.length)}`;
      const managedControllerHeartbeat = controllerHeartbeats.get(executionId) ?? null;
      if (managedControllerHeartbeat) {
        record.controllerAcceptedAt ??= managedControllerHeartbeat;
        record.controllerHeartbeatAt = managedControllerHeartbeat;
        const heartbeatExpiry = Date.parse(managedControllerHeartbeat) + dispatchLeaseMs;
        if (!record.dispatchExpiresAt || heartbeatExpiry > Date.parse(record.dispatchExpiresAt)) {
          record.dispatchExpiresAt = new Date(heartbeatExpiry).toISOString();
        }
      }
      const controllerLeaseActive = Boolean(
        (managedControllerHeartbeat || record.controllerAcceptedAt)
        && record.dispatchExpiresAt
        && Date.parse(record.dispatchExpiresAt) > nowDate.getTime()
      );
      const compatibleBuiltinGenerationLock = allowed
        && lock?.leaseMode === 'durable'
        && lock.kind === 'image_generation';
      let canDispatch = false;
      let canRedispatch = false;

      if (group.preparing > 0) {
        record.resumeRequested = false;
        record.dispatchedAt = null;
        record.dispatchExpiresAt = null;
        record.nextRetryAt = null;
        updatePhase(record, 'preparing', 'prompt_preparing', `正在由 SDK 准备 ${group.preparing} 项 Prompt 重绘请求`, nowText);
      } else if (group.terminal) {
        record.resumeRequested = false;
        record.dispatchedAt = null;
        record.dispatchExpiresAt = null;
        record.nextRetryAt = null;
        if (group.counts.completed > 0) {
          updatePhase(record, 'review', 'pending_review', `${batchLabel}结果已生成，可在图库查看`, nowText);
        } else {
          updatePhase(record, 'failed', 'terminal_failed', `${batchLabel}已达到生成重试上限`, nowText);
        }
      } else if (group.activeState) {
        const pooledClaims = group.activeStates.filter(({ state }) => (
          state.status === 'generating'
          && typeof state.workerExecutionId === 'string'
          && Number.isInteger(state.workerSlot)
        ));
        const exactLock = lock?.kind === 'image_revision'
          && lock.batchId === group.batchId
          && group.activeStates.some(({ item }) => item.imageId === lock.key);
        const activityAge = nowDate.getTime() - Date.parse(group.activeState.state.updatedAt);
        const recentlyUpdated = activityAge < activeRedispatchMs;
        const pooledActive = pooledClaims.length === group.activeStates.length
          && pooledClaims.every(({ state }) => (
            ownedExecutionIds.has(state.workerExecutionId)
            || recentlyUpdated
          ));
        const foreignLock = Boolean(lock && !exactLock && !pooledActive);
        const recoverableWithoutLock = !lock && group.activeState.state.status === 'claim_pending';
        canRedispatch = !foreignLock
          && (recoverableWithoutLock
            || ((exactLock || pooledActive) && activityAge >= activeRedispatchMs));
        canDispatch = record.resumeRequested && canRedispatch;
        const message = exactLock || pooledActive
          ? `${batchLabel}正在执行（${group.counts.active} 个活动槽位）`
          : recoverableWithoutLock
            ? '返修领取状态需要恢复派发'
            : '返修活动状态与流水线锁不一致，需要人工检查';
        updatePhase(
          record,
          'active',
          exactLock || pooledActive ? 'worker_active' : 'worker_recovery_required',
          message,
          nowText
        );
      } else if (record.reason === 'manual_handoff' && record.dispatchedAt) {
        record.dispatchExpiresAt = null;
        record.nextRetryAt = null;
        updatePhase(
          record,
          'dispatched',
          'manual_handoff',
          `${batchLabel}交接指令已复制，等待在 Codex 中手动提交`,
          nowText
        );
        canRedispatch = true;
      } else if (record.dispatchReceipt?.sessionDispatched
        && record.dispatchedAt
        && controllerLeaseActive) {
        record.nextRetryAt = null;
        updatePhase(
          record,
          'dispatched',
          'controller_active',
          `${batchLabel}控制会话已接管`,
          nowText
        );
      } else if (dispatchExhausted(group)) {
        record.nextRetryAt = null;
        record.lastError = record.lastError || '连续派发后未观察到 Worker 领取';
        updatePhase(record, 'failed', 'dispatch_retry_exhausted', `${batchLabel}自动派发已达上限，可人工重派`, nowText);
        canRedispatch = true;
      } else if (!allowed) {
        updatePhase(record, 'waiting_idle', 'project_task_active', '正在等待项目后台任务结束', nowText);
      } else if (lock && !compatibleBuiltinGenerationLock) {
        updatePhase(record, 'waiting_idle', 'pipeline_locked', `正在等待项目流水线空闲：${safeErrorText(lock.kind)}`, nowText);
      } else {
        if (record.dispatchedAt && group.lastActivityAt) {
          const activityExpiry = Date.parse(group.lastActivityAt) + dispatchLeaseMs;
          if (!record.dispatchExpiresAt || activityExpiry > Date.parse(record.dispatchExpiresAt)) {
            record.dispatchExpiresAt = new Date(activityExpiry).toISOString();
          }
        }
        const expiresAt = record.dispatchExpiresAt ? Date.parse(record.dispatchExpiresAt) : 0;
        if (expiresAt > nowDate.getTime()) {
          const waitingForController = record.dispatchReceipt?.sessionDispatched === true;
          updatePhase(
            record,
            'dispatched',
            waitingForController ? 'controller_accepting' : 'dispatch_in_flight',
            waitingForController
              ? `${batchLabel}已交给 Codex，正在等待控制会话接管`
              : `${batchLabel}已派发，正在等待 Worker 领取`,
            nowText
          );
          canRedispatch = false;
        } else {
          if (record.dispatchedAt && !record.nextRetryAt) {
            const backoff = Math.min(60_000, retryBaseMs * (2 ** Math.max(0, record.dispatchAttempts - 1)));
            record.nextRetryAt = new Date(Math.max(expiresAt, nowDate.getTime()) + backoff).toISOString();
            record.lastError = record.lastError || '派发后未观察到 Worker 领取';
          }
          if (record.nextRetryAt && Date.parse(record.nextRetryAt) > nowDate.getTime()) {
            updatePhase(record, 'waiting_idle', 'dispatch_backoff', '上次派发未领取，正在等待自动重试', nowText);
          } else {
            record.dispatchedAt = null;
            record.dispatchExpiresAt = null;
            record.nextRetryAt = null;
            record.dispatchAttemptId = null;
            record.dispatchReceipt = null;
            record.controllerAcceptedAt = null;
            record.controllerHeartbeatAt = null;
            updatePhase(record, 'queued', 'queued', `${batchLabel}已入队，可以派发`, nowText);
            canDispatch = true;
          }
        }
      }
      statuses.push(publicStatus(projectId, group, record, { canDispatch, canRedispatch }));
    }
    return statuses;
  };
}
