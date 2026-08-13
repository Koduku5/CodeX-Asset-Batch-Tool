import { canonicalSha256 } from '../../../engine/scripts/lib/pipeline_runtime.mjs';
import {
  MAX_IMAGE_REVISION_ATTEMPTS,
  REVISION_BATCH_ID_PATTERN
} from '../../../engine/scripts/lib/image-revision/constants.mjs';
import {
  ACTIVE_REVISION_STATUSES,
  assertProgressMatchesQueueItem
} from '../../../engine/scripts/lib/image-revision/progress-contracts.mjs';

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const SUPERVISOR_VERSION = 1;
const SUPERVISOR_KIND = 'gallery-revision-supervisor';
const SUPERVISOR_STATUSES = new Set([
  'queued',
  'waiting_idle',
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
  'worker_active',
  'worker_recovery_required',
  'pending_review',
  'terminal_failed',
  'dispatch_retry_exhausted'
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
  'resumeRequested'
]);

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

const validateRecord = (value, batchId) => {
  if (!exactKeys(value, RECORD_KEYS)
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
    || typeof value.resumeRequested !== 'boolean') {
    throw new Error(`返修 supervisor 批次记录无效：${batchId}`);
  }
  return { ...value };
};

export const validateSupervisorStore = (value) => {
  if (!exactKeys(value, ['version', 'kind', 'updatedAt', 'batches'])
    || value.version !== SUPERVISOR_VERSION
    || value.kind !== SUPERVISOR_KIND
    || !isIsoDateTime(value.updatedAt)
    || !isObject(value.batches)) {
    throw new Error('返修 supervisor 状态文件无效');
  }
  return {
    ...value,
    batches: Object.fromEntries(
      Object.entries(value.batches).map(([batchId, record]) => [batchId, validateRecord(record, batchId)])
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
    if (ACTIVE_REVISION_STATUSES.includes(state.status)) activeStates.push({ item, state });
  }
  if (activeStates.length > 1) throw new Error('图片返修进度存在多个活动任务');

  const groups = new Map();
  for (const item of queue.items) {
    if (!groups.has(item.batchId)) groups.set(item.batchId, { batchId: item.batchId, items: [] });
    groups.get(item.batchId).items.push(item);
  }
  for (const group of groups.values()) {
    const counts = { pending: 0, active: 0, completed: 0, retryableFailed: 0, failed: 0 };
    let lastActivityAt = null;
    let activeState = null;
    for (const item of group.items) {
      const state = progress.items[item.imageId];
      if (state?.updatedAt && (!lastActivityAt || Date.parse(state.updatedAt) > Date.parse(lastActivityAt))) {
        lastActivityAt = state.updatedAt;
      }
      if (!state) counts.pending += 1;
      else if (ACTIVE_REVISION_STATUSES.includes(state.status)) {
        counts.active += 1;
        activeState = { item, state };
      } else if (state.status === 'completed') counts.completed += 1;
      else if (state.status === 'failed'
        && !state.terminal
        && state.attempts < MAX_IMAGE_REVISION_ATTEMPTS) counts.retryableFailed += 1;
      else counts.failed += 1;
    }
    group.counts = counts;
    group.kind = group.items.every((item) => item.operation === 'derivation')
      ? 'derivation'
      : 'revision';
    group.activeState = activeState;
    group.lastActivityAt = lastActivityAt;
    group.createdAt = group.items.map((item) => item.createdAt).sort()[0];
    group.queueFingerprint = recordFingerprint(group.items);
    group.executable = counts.pending + counts.retryableFailed + counts.active > 0;
    group.terminal = counts.completed + counts.failed === group.items.length;
  }
  return { groups: [...groups.values()], active: activeStates[0] ?? null };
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
  resumeRequested: false
});

const updatePhase = (record, status, reason, message, nowText) => {
  if (record.status !== status || record.reason !== reason || record.message !== message) {
    record.status = status;
    record.reason = reason;
    record.message = message;
    record.updatedAt = nowText;
  }
};

const publicStatus = (projectId, group, record, { canDispatch = false, canRedispatch = false } = {}) => ({
  version: 1,
  projectId,
  batchId: group.batchId,
  kind: group.kind,
  status: record.status,
  reason: record.reason,
  message: record.message,
  createdAt: record.createdAt,
  updatedAt: record.updatedAt,
  nextRetryAt: record.nextRetryAt,
  dispatchAttempts: record.dispatchAttempts,
  canDispatch,
  canRedispatch,
  pending: group.counts.pending + group.counts.retryableFailed,
  active: group.counts.active,
  completed: group.counts.completed,
  failed: group.counts.failed,
  total: group.items.length
});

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
  return ({ projectId, summaries, store, lock, projectBusy, nowDate }) => {
    const nowText = iso(nowDate);
    for (const group of summaries.groups) {
      const existing = store.batches[group.batchId];
      if (!existing) store.batches[group.batchId] = initialRecord(group, nowText);
      else if (existing.queueFingerprint !== group.queueFingerprint) {
        throw new Error(`返修批次队列指纹已变化：${group.batchId}`);
      }
    }

    const activeBatchId = summaries.active?.item.batchId ?? null;
    const dispatchExhausted = (group) => {
      const record = store.batches[group.batchId];
      return record.dispatchAttempts >= maxDispatchAttempts
        && record.dispatchExpiresAt
        && Date.parse(record.dispatchExpiresAt) <= nowDate.getTime();
    };
    const ownerBatchId = activeBatchId ?? summaries.groups.find((group) => (
      group.executable && !dispatchExhausted(group)
    ))?.batchId ?? null;

    const statuses = [];
    for (const group of summaries.groups) {
      const record = store.batches[group.batchId];
      const batchLabel = group.kind === 'derivation' ? '衍生批次' : '返修批次';
      let canDispatch = false;
      let canRedispatch = false;

      if (group.terminal) {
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
        const exactLock = lock?.kind === 'image_revision'
          && lock.batchId === group.batchId
          && lock.key === group.activeState.item.imageId;
        const activityAge = nowDate.getTime() - Date.parse(group.activeState.state.updatedAt);
        const foreignLock = Boolean(lock && !exactLock);
        const recoverableWithoutLock = !lock && group.activeState.state.status === 'claim_pending';
        canRedispatch = !foreignLock
          && (recoverableWithoutLock || (exactLock && activityAge >= activeRedispatchMs));
        canDispatch = record.resumeRequested && canRedispatch;
        const message = exactLock
          ? `${batchLabel}正在执行`
          : recoverableWithoutLock
            ? '返修领取状态需要恢复派发'
            : '返修活动状态与流水线锁不一致，需要人工检查';
        updatePhase(
          record,
          'active',
          exactLock ? 'worker_active' : 'worker_recovery_required',
          message,
          nowText
        );
      } else if (dispatchExhausted(group)) {
        record.nextRetryAt = null;
        record.lastError = record.lastError || '连续派发后未观察到 Worker 领取';
        updatePhase(record, 'failed', 'dispatch_retry_exhausted', `${batchLabel}自动派发已达上限，可人工重派`, nowText);
        canRedispatch = true;
      } else if (group.batchId !== ownerBatchId) {
        updatePhase(record, 'waiting_idle', 'earlier_batch_pending', `正在等待更早的图片任务结束`, nowText);
      } else if (projectBusy) {
        updatePhase(record, 'waiting_idle', 'project_task_active', '正在等待项目后台任务结束', nowText);
      } else if (lock) {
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
          updatePhase(record, 'dispatched', 'dispatch_in_flight', `${batchLabel}已派发，正在等待 Worker 领取`, nowText);
          canRedispatch = true;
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
