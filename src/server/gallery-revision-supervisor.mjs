import {
  REVISION_BATCH_ID_PATTERN
} from '../../engine/scripts/lib/image-revision/constants.mjs';
import {
  readImageRevisionProgress
} from '../../engine/scripts/lib/image-revision/progress-contracts.mjs';
import { readImageRevisionQueue } from '../../engine/scripts/lib/image-revision/queue-store.mjs';
import {
  classifyTransientPipelineLockOwner,
  readPipelineLock
} from '../../engine/scripts/lib/pipeline_runtime.mjs';
import {
  imagegenRecoveryExpired,
  nextImagegenRecoveryDelay
} from '../../engine/scripts/lib/imagegen-persistence-recovery.mjs';
import { recoverPooledImageRevisionBatch } from '../../engine/scripts/lib/image-revision/pooled-recovery.mjs';
import { createImagegenDispatchAttemptId } from './imagegen-orchestrator-ticket.mjs';
import { createRevisionSupervisorSnapshotRunner } from './gallery/revision-supervisor-snapshot.mjs';
import {
  createRevisionSupervisorReconciler,
} from './gallery/revision-supervisor-state.mjs';

const PROJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;

export class GalleryRevisionSupervisorError extends Error {
  constructor(code, message, { status = 409, cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'GalleryRevisionSupervisorError';
    this.code = code;
    this.status = status;
  }
}

const fail = (code, message, options) => {
  throw new GalleryRevisionSupervisorError(code, message, options);
};

const iso = (date) => date.toISOString();

const requireProjectId = (value) => {
  if (typeof value !== 'string' || !PROJECT_ID_PATTERN.test(value)) {
    fail('INVALID_PROJECT_ID', '项目编号格式无效', { status: 400 });
  }
  return value;
};

const requireBatchId = (value) => {
  if (typeof value !== 'string' || !REVISION_BATCH_ID_PATTERN.test(value)) {
    fail('INVALID_REVISION_BATCH_ID', '返修批次编号格式无效', { status: 400 });
  }
  return value;
};

export function createGalleryRevisionSupervisor({
  resolveProjectRoot,
  scanProjects = async () => [],
  withGalleryAdmission = null,
  withProjectIdle = async (_projectId, operation) => operation(),
  withDerivationAdmission = async (_projectId, operation) => operation(),
  hasActiveTask = () => false,
  canDispatchGallery = null,
  canDispatchDerivation = () => true,
  readQueue = readImageRevisionQueue,
  readProgress = readImageRevisionProgress,
  readLock = readPipelineLock,
  classifyLockOwner = classifyTransientPipelineLockOwner,
  now = () => new Date(),
  dispatchLeaseMs = 120_000,
  activeRedispatchMs = 15 * 60_000,
  retryBaseMs = 5_000,
  maxDispatchAttempts = 8,
  galleryConcurrency = 3,
  getGalleryConcurrency = async () => galleryConcurrency,
  migrateProjectLayout = null,
  productionCoordinatorEnabled = false
} = {}) {
  if (typeof resolveProjectRoot !== 'function') throw new TypeError('resolveProjectRoot is required');
  if (typeof scanProjects !== 'function') throw new TypeError('scanProjects is required');
  if ((withGalleryAdmission !== null && typeof withGalleryAdmission !== 'function')
    || typeof withProjectIdle !== 'function'
    || typeof withDerivationAdmission !== 'function'
    || typeof hasActiveTask !== 'function'
    || (canDispatchGallery !== null && typeof canDispatchGallery !== 'function')
    || typeof canDispatchDerivation !== 'function'
    || typeof classifyLockOwner !== 'function') {
    throw new TypeError('project idle dependencies must be functions');
  }
  for (const [name, value] of Object.entries({ dispatchLeaseMs, activeRedispatchMs, retryBaseMs })) {
    if (!Number.isSafeInteger(value) || value < 100) throw new TypeError(`${name} must be at least 100`);
  }
  if (!Number.isSafeInteger(maxDispatchAttempts) || maxDispatchAttempts < 1 || maxDispatchAttempts > 100) {
    throw new TypeError('maxDispatchAttempts must be between 1 and 100');
  }
  if (!Number.isInteger(galleryConcurrency) || galleryConcurrency < 1 || galleryConcurrency > 4) {
    throw new TypeError('galleryConcurrency must be an integer from 1 to 4');
  }
  if (typeof getGalleryConcurrency !== 'function') throw new TypeError('getGalleryConcurrency must be a function');
  if (migrateProjectLayout !== null && typeof migrateProjectLayout !== 'function') {
    throw new TypeError('migrateProjectLayout must be a function');
  }
  if (typeof productionCoordinatorEnabled !== 'boolean') {
    throw new TypeError('productionCoordinatorEnabled must be boolean');
  }
  const admitGallery = withGalleryAdmission ?? (async (projectId, lane, operation) => (
    lane === 'gallery-derivation'
      ? withDerivationAdmission(projectId, operation)
      : withProjectIdle(projectId, operation, { action: 'dispatch-gallery-revision' })
  ));
  const canDispatchLane = canDispatchGallery ?? (async (projectId, lane) => (
    lane === 'gallery-derivation' ? canDispatchDerivation(projectId) : !hasActiveTask(projectId)
  ));

  const projectSerial = new Map();
  const sharedSnapshots = new Map();

  const withProjectSerial = async (projectId, operation) => {
    const previous = projectSerial.get(projectId) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(operation);
    projectSerial.set(projectId, current);
    try {
      return await current;
    } finally {
      if (projectSerial.get(projectId) === current) projectSerial.delete(projectId);
    }
  };

  const reconcile = createRevisionSupervisorReconciler({
    maxDispatchAttempts,
    activeRedispatchMs,
    dispatchLeaseMs,
    retryBaseMs
  });
  const { resolveRoot, runSnapshot } = createRevisionSupervisorSnapshotRunner({
    resolveProjectRoot,
    migrateProjectLayout,
    getGalleryConcurrency,
    readQueue,
    readProgress,
    readLock,
    classifyLockOwner,
    hasActiveTask,
    canDispatchLane,
    withProjectSerial,
    reconcile,
    now,
    fail,
    SupervisorError: GalleryRevisionSupervisorError
  });
  const recoveryActive = new Map();
  const scheduleRecovery = (projectId, batchId) => {
    const key = `${projectId}\0${batchId}`;
    if (recoveryActive.has(key)) return;
    const operation = Promise.resolve().then(async () => {
      let attempt = 0;
      let startedAt = null;
      await runSnapshot(projectId, ({ store }) => {
        const record = store.batches[batchId];
        if (!record || record.recovery.state === 'blocked') return;
        startedAt = record.recovery.startedAt ?? iso(now());
        attempt = record.recovery.attempt + 1;
        record.recovery = {
          ...record.recovery,
          state: 'recovering',
          attempt,
          startedAt,
          nextRetryAt: null,
          message: '正在自动恢复已生成但未落库的图库图片。'
        };
      });
      if (!startedAt || attempt < 1) return;
      const projectRoot = await resolveRoot(projectId);
      const expired = imagegenRecoveryExpired({ startedAt, attempt, now: now() });
      let result;
      try {
        result = await recoverPooledImageRevisionBatch({
          root: projectRoot,
          batchId,
          expireTransient: expired
        });
      } catch (error) {
        await runSnapshot(projectId, ({ store }) => {
          const record = store.batches[batchId];
          if (!record) return;
          record.recovery = {
            ...record.recovery,
            state: 'blocked',
            blocked: Math.max(1, record.recovery.blocked),
            nextRetryAt: null,
            message: String(error?.message || error).replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(0, 500)
          };
        });
        return;
      }
      let nextDelay = null;
      await runSnapshot(projectId, ({ store }) => {
        const record = store.batches[batchId];
        if (!record) return;
        const detected = Math.max(record.recovery.detected, result.detected ?? 0);
        const recovered = record.recovery.recovered + (result.completed?.length ?? 0);
        const retryQueued = record.recovery.retryQueued + (result.revoked?.length ?? 0);
        if (result.pending?.length) {
          nextDelay = nextImagegenRecoveryDelay(attempt);
          record.recovery = {
            ...record.recovery,
            state: 'retry_wait',
            detected,
            recovered,
            retryQueued,
            nextRetryAt: new Date(now().getTime() + nextDelay).toISOString(),
            message: '图库图片已经生成，正在等待 Codex Prompt 证据刷盘后自动落库。'
          };
        } else {
          record.recovery = {
            ...record.recovery,
            state: retryQueued > 0 ? 'retry_queued' : 'recovered',
            detected,
            recovered,
            retryQueued,
            nextRetryAt: null,
            message: retryQueued > 0
              ? `已恢复 ${recovered} 张；${retryQueued} 张缺少可信证据，已重新入队。`
              : `已自动恢复 ${recovered} 张图库图片。`
          };
        }
      });
      if (nextDelay !== null) {
        const timer = setTimeout(() => scheduleRecovery(projectId, batchId), nextDelay);
        timer.unref?.();
      }
    }).finally(() => {
      if (recoveryActive.get(key) === operation) recoveryActive.delete(key);
    });
    recoveryActive.set(key, operation);
  };
  const triggerRecoveries = (snapshot) => {
    // In production sidecar mode every recovery decision must be fenced by the
    // shared RecoveryPort.  The legacy batch recovery below proves only the
    // historical nonce and therefore must never race or bypass ClaimFenceV1.
    if (productionCoordinatorEnabled) return;
    const nowMs = now().getTime();
    for (const status of snapshot.statuses) {
      if (status.reason !== 'worker_recovery_required'
        || status.recovery.state === 'blocked'
        || (status.recovery.nextRetryAt && Date.parse(status.recovery.nextRetryAt) > nowMs)) continue;
      scheduleRecovery(snapshot.projectId, status.batchId);
    }
  };
  const withSnapshot = async (projectId, mutate = null, options = undefined) => {
    const id = requireProjectId(projectId);
    if (mutate) {
      const snapshot = await runSnapshot(id, mutate, options);
      triggerRecoveries(snapshot);
      return snapshot;
    }
    const existing = sharedSnapshots.get(id);
    if (existing) return existing;
    const current = runSnapshot(id).then((snapshot) => {
      triggerRecoveries(snapshot);
      return snapshot;
    });
    sharedSnapshots.set(id, current);
    try {
      return await current;
    } finally {
      if (sharedSnapshots.get(id) === current) sharedSnapshots.delete(id);
    }
  };

  const listBatches = async ({ projectId } = {}) => {
    const snapshot = await withSnapshot(projectId);
    return Object.freeze({
      version: 2,
      projectId: snapshot.projectId,
      batches: Object.freeze([...snapshot.statuses].reverse().map(Object.freeze))
    });
  };

  const getBatch = async ({ projectId, batchId } = {}) => {
    const batch = requireBatchId(batchId);
    const snapshot = await withSnapshot(projectId);
    const status = snapshot.statuses.find((candidate) => candidate.batchId === batch);
    if (!status) fail('REVISION_BATCH_NOT_FOUND', '返修批次不存在', { status: 404 });
    return Object.freeze(status);
  };

  const beginDispatchInternal = async ({ projectId, batchId } = {}) => {
    const id = requireProjectId(projectId);
    const batch = requireBatchId(batchId);
    const preview = await getBatch({ projectId: id, batchId: batch });
    const lane = preview.kind === 'derivation' ? 'gallery-derivation' : 'gallery-revision';
    try {
      return await admitGallery(id, lane, async () => {
        let resume = false;
        const snapshot = await withSnapshot(id, ({ store, statuses }) => {
          const current = statuses.find((candidate) => candidate.batchId === batch);
          if (!current) fail('REVISION_BATCH_NOT_FOUND', '返修批次不存在', { status: 404 });
          if (!current.canDispatch || !['queued', 'active'].includes(current.status)) {
            fail('REVISION_BATCH_NOT_READY', current.message || '返修批次当前不可派发');
          }
          resume = current.status === 'active';
          const record = store.batches[batch];
          const dispatchedAt = now();
          const dispatchAttemptId = createImagegenDispatchAttemptId();
          record.dispatchAttempts += 1;
          record.dispatchedAt = iso(dispatchedAt);
          record.dispatchExpiresAt = new Date(dispatchedAt.getTime() + dispatchLeaseMs).toISOString();
          record.nextRetryAt = null;
          record.lastError = '';
          record.resumeRequested = false;
          record.dispatchAttemptId = dispatchAttemptId;
          record.dispatchReceipt = null;
          record.controllerAcceptedAt = null;
          record.controllerHeartbeatAt = null;
        }, { admittedLane: lane });
        const status = snapshot.statuses.find((candidate) => candidate.batchId === batch);
        return Object.freeze({ ...status, resume });
      });
    } catch (error) {
      if (error instanceof GalleryRevisionSupervisorError) throw error;
      if (error?.code === 'PROJECT_TASK_BUSY') {
        fail('REVISION_BATCH_NOT_READY', '项目后台任务正在执行，返修批次已保留等待');
      }
      throw error;
    }
  };

  const beginDispatch = (input) => {
    if (productionCoordinatorEnabled) {
      fail(
        'LEGACY_GALLERY_DISPATCH_DISABLED',
        '图库 ImageGen 已由 App Server sidecar 接管，旧桌面派发入口不可回退'
      );
    }
    return beginDispatchInternal(input);
  };

  const beginManagedDispatch = (input) => {
    if (!productionCoordinatorEnabled) {
      fail('MANAGED_GALLERY_DISPATCH_DISABLED', 'App Server sidecar 尚未启用');
    }
    return beginDispatchInternal(input);
  };

  const markManualHandoff = async ({ projectId, batchId } = {}) => {
    if (productionCoordinatorEnabled) {
      fail(
        'LEGACY_GALLERY_FALLBACK_DISABLED',
        '图库 ImageGen 已由 App Server sidecar 接管，不得降级为手动交接'
      );
    }
    const batch = requireBatchId(batchId);
    const snapshot = await withSnapshot(projectId, ({ store, statuses }) => {
      const current = statuses.find((candidate) => candidate.batchId === batch);
      if (!current) fail('REVISION_BATCH_NOT_FOUND', '返修批次不存在', { status: 404 });
      if (current.reason === 'manual_handoff') return;
      if (current.status !== 'dispatched' || current.reason !== 'dispatch_in_flight') {
        fail('REVISION_BATCH_NOT_DISPATCHED', current.message || '返修批次当前不在派发中');
      }
      const record = store.batches[batch];
      record.status = 'dispatched';
      record.reason = 'manual_handoff';
      record.message = '返修批次交接指令已复制，等待在 Codex 中手动提交';
      record.updatedAt = iso(now());
      record.dispatchExpiresAt = null;
      record.nextRetryAt = null;
      record.lastError = '';
      record.resumeRequested = false;
      record.dispatchReceipt = record.dispatchAttemptId ? {
        attemptId: record.dispatchAttemptId,
        lane: current.kind === 'derivation' ? 'gallery-derivation' : 'gallery-revision',
        sessionDispatched: false,
        controllerAccepted: false,
        dispatchMode: 'clipboard-fallback',
        recordedAt: iso(now())
      } : null;
    });
    return Object.freeze(snapshot.statuses.find((candidate) => candidate.batchId === batch));
  };

  const requestRedispatch = async ({ projectId, batchId } = {}) => {
    const batch = requireBatchId(batchId);
    const snapshot = await withSnapshot(projectId, ({ store, statuses }) => {
      const current = statuses.find((candidate) => candidate.batchId === batch);
      if (!current) fail('REVISION_BATCH_NOT_FOUND', '返修批次不存在', { status: 404 });
      if (current.status === 'review' || current.reason === 'terminal_failed') {
        fail('REVISION_BATCH_TERMINAL', '返修批次已进入终态');
      }
      if (!current.canRedispatch) {
        fail('REVISION_BATCH_NOT_READY', current.message || '返修批次当前不可重新派发');
      }
      const record = store.batches[batch];
      if (current.status === 'active') {
        record.resumeRequested = true;
      } else {
        if (current.reason === 'dispatch_retry_exhausted') record.dispatchAttempts = 0;
        record.dispatchedAt = null;
        record.dispatchExpiresAt = null;
        record.nextRetryAt = null;
        record.lastError = '';
        record.dispatchAttemptId = null;
        record.dispatchReceipt = null;
        record.controllerAcceptedAt = null;
        record.controllerHeartbeatAt = null;
      }
      record.updatedAt = iso(now());
    });
    return Object.freeze(snapshot.statuses.find((candidate) => candidate.batchId === batch));
  };

  const listPendingActions = async ({ consumer = 'legacy' } = {}) => {
    if (!['legacy', 'app-server-sidecar'].includes(consumer)) {
      throw new TypeError('pending action consumer is invalid');
    }
    if (productionCoordinatorEnabled && consumer !== 'app-server-sidecar') {
      return Object.freeze([]);
    }
    const projects = await scanProjects();
    const actions = [];
    for (const project of projects) {
      const projectId = project?.metadata?.projectId;
      if (!projectId || !project.rootPath) continue;
      const snapshot = await withSnapshot(projectId).catch(() => null);
      if (!snapshot) continue;
      // Elect one oldest dispatchable batch per lane while keeping cold-start relay single-flight.
      for (const lane of ['gallery-revision', 'gallery-derivation']) {
        const controllerActive = snapshot.activeControllerLanes.has(lane);
        const coldStartInFlight = snapshot.statuses.some((batch) => (
          batch.lane === lane && ['dispatched', 'active'].includes(batch.status)
        ));
        if (!controllerActive && coldStartInFlight) continue;
        const candidate = snapshot.statuses.find((batch) => (
          batch.lane === lane && batch.status === 'queued' && batch.canDispatch === true
        ));
        if (!candidate) continue;
        actions.push(Object.freeze({
          projectId,
          batchId: candidate.batchId,
          kind: candidate.kind,
          lane,
          action: 'dispatch'
        }));
      }
    }
    return Object.freeze(actions);
  };
  const recordDispatchReceipt = async ({
    projectId,
    batchId,
    lane,
    dispatchAttemptId,
    sessionDispatched,
    controllerAccepted = false,
    dispatchMode
  } = {}) => {
    if (productionCoordinatorEnabled) {
      fail(
        'LEGACY_GALLERY_DISPATCH_RECEIPT_DISABLED',
        '图库 ImageGen 已由 App Server sidecar 接管，旧桌面派发回执不得修改生产执行'
      );
    }
    const batch = requireBatchId(batchId);
    if (!['gallery-revision', 'gallery-derivation'].includes(lane)
      || !/^[a-f0-9]{32}$/u.test(dispatchAttemptId)
      || typeof sessionDispatched !== 'boolean'
      || typeof controllerAccepted !== 'boolean'
      || !['codex-desktop-task', 'managed-controller-mailbox', 'clipboard-fallback'].includes(dispatchMode)) {
      fail('INVALID_GALLERY_DISPATCH_RECEIPT', '图库派发回执无效', { status: 400 });
    }
    const snapshot = await withSnapshot(projectId, ({ store, statuses }) => {
      const current = statuses.find((candidate) => candidate.batchId === batch);
      if (!current) fail('REVISION_BATCH_NOT_FOUND', '返修批次不存在', { status: 404 });
      const expectedLane = current.kind === 'derivation' ? 'gallery-derivation' : 'gallery-revision';
      const record = store.batches[batch];
      if (expectedLane !== lane || record.dispatchAttemptId !== dispatchAttemptId) {
        fail('GALLERY_DISPATCH_RECEIPT_STALE', '图库派发回执不属于当前派发尝试');
      }
      if (record.dispatchReceipt) {
        const existing = record.dispatchReceipt;
        if (existing.attemptId === dispatchAttemptId
          && existing.lane === lane
          && existing.sessionDispatched === sessionDispatched
          && existing.controllerAccepted === controllerAccepted
          && existing.dispatchMode === dispatchMode) return;
        fail('GALLERY_DISPATCH_RECEIPT_CONFLICT', '图库派发回执与已登记结果冲突');
      }
      const recordedAt = iso(now());
      record.dispatchReceipt = {
        attemptId: dispatchAttemptId,
        lane,
        sessionDispatched,
        controllerAccepted,
        dispatchMode,
        recordedAt
      };
      if (sessionDispatched) {
        const acceptanceExpiry = new Date(now().getTime() + Math.max(
          dispatchLeaseMs, Math.min(activeRedispatchMs, 5 * 60_000)
        )).toISOString();
        if (!record.dispatchExpiresAt || record.dispatchExpiresAt < acceptanceExpiry) {
          record.dispatchExpiresAt = acceptanceExpiry;
        }
      }
      if (controllerAccepted) {
        record.controllerAcceptedAt = recordedAt;
        record.controllerHeartbeatAt = recordedAt;
      }
      if (!sessionDispatched) {
        record.dispatchExpiresAt = null;
        record.nextRetryAt = new Date(now().getTime() + retryBaseMs).toISOString();
      }
    });
    return Object.freeze(snapshot.statuses.find((candidate) => candidate.batchId === batch));
  };
  return Object.freeze({
    listBatches,
    getBatch,
    beginDispatch,
    beginManagedDispatch,
    markManualHandoff,
    requestRedispatch,
    listPendingActions,
    recordDispatchReceipt
  });
}
