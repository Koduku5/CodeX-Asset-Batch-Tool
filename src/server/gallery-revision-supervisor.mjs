import path from 'node:path';

import {
  acquirePipelineLock,
  canonicalSha256,
  classifyTransientPipelineLockOwner,
  readJsonFile,
  readPipelineLock,
  releasePipelineLock,
  writeJsonAtomic
} from '../../engine/scripts/lib/pipeline_runtime.mjs';
import {
  REVISION_BATCH_ID_PATTERN
} from '../../engine/scripts/lib/image-revision/constants.mjs';
import {
  ensureImageRevisionCache,
  getImageRevisionPaths
} from '../../engine/scripts/lib/image-revision/paths.mjs';
import {
  readImageRevisionProgress
} from '../../engine/scripts/lib/image-revision/progress-contracts.mjs';
import { readImageRevisionQueue } from '../../engine/scripts/lib/image-revision/queue-store.mjs';
import { readImagegenPoolState } from '../../engine/scripts/lib/imagegen-pool-state.mjs';
import {
  createRevisionSupervisorReconciler,
  makeEmptySupervisorStore,
  summarizeRevisionBatches,
  validateSupervisorStore
} from './gallery/revision-supervisor-state.mjs';

const PROJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const GALLERY_DERIVATION_CONCURRENCY = 2;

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

const rootPathFromResolution = (resolution) => {
  const value = typeof resolution === 'string' ? resolution : resolution?.rootPath;
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')) {
    fail('REVISION_PROJECT_UNAVAILABLE', '返修项目根不可用', { status: 503 });
  }
  return path.resolve(value);
};

export function createGalleryRevisionSupervisor({
  resolveProjectRoot,
  scanProjects = async () => [],
  withProjectIdle = async (_projectId, operation) => operation(),
  withDerivationAdmission = async (_projectId, operation) => operation(),
  hasActiveTask = () => false,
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
  getGalleryConcurrency = async () => galleryConcurrency
} = {}) {
  if (typeof resolveProjectRoot !== 'function') throw new TypeError('resolveProjectRoot is required');
  if (typeof scanProjects !== 'function') throw new TypeError('scanProjects is required');
  if (typeof withProjectIdle !== 'function'
    || typeof withDerivationAdmission !== 'function'
    || typeof hasActiveTask !== 'function'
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

  const resolveRoot = async (projectId) => rootPathFromResolution(await resolveProjectRoot(projectId));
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

  const runSnapshot = (id, mutate = null) => withProjectSerial(id, async () => {
      const projectRoot = await resolveRoot(id);
      const paths = await ensureImageRevisionCache(getImageRevisionPaths(projectRoot));
      const supervisorPath = path.join(paths.revisionCacheDir, 'supervisor.json');
      const supervisorLockPath = path.join(paths.revisionCacheDir, '.supervisor.lock');
      const guard = await acquirePipelineLock(supervisorLockPath, {
        kind: 'gallery_revision_supervisor',
        key: id,
        leaseMode: 'transient'
      });
      try {
        const configuredConcurrency = await getGalleryConcurrency({ projectId: id });
        if (!Number.isInteger(configuredConcurrency) || configuredConcurrency < 1 || configuredConcurrency > 4) {
          fail('REVISION_SUPERVISOR_UNAVAILABLE', '图库任务并发配置无效', { status: 503 });
        }
        const [
          queue,
          progress,
          rawPipelineLock,
          rawStore,
          projectBusy,
          derivationAllowed,
          poolState,
          derivationPoolState
        ] = await Promise.all([
          readQueue(paths),
          readProgress(paths),
          readLock(paths.pipelineLockPath),
          readJsonFile(supervisorPath, {
            fallback: makeEmptySupervisorStore(),
            label: '图库返修 supervisor',
            retries: 2
          }),
          Promise.resolve(hasActiveTask(id)),
          Promise.resolve(canDispatchDerivation(id)),
          readImagegenPoolState(paths.poolStatePath, configuredConcurrency),
          readImagegenPoolState(paths.derivationPoolStatePath, GALLERY_DERIVATION_CONCURRENCY)
        ]);
        const staleTransientOwner = rawPipelineLock?.leaseMode === 'transient'
          ? await classifyLockOwner(rawPipelineLock)
          : null;
        const pipelineLock = ['dead', 'identity_mismatch'].includes(staleTransientOwner)
          ? null
          : rawPipelineLock;
        const store = validateSupervisorStore(rawStore);
        const before = canonicalSha256(store.batches);
        const summaries = summarizeRevisionBatches(queue, progress);
        const withConcurrency = (values) => values.map((status) => {
          const selectedPool = status.kind === 'derivation' ? derivationPoolState : poolState;
          return {
            ...status,
            concurrency: {
              configured: selectedPool.configuredConcurrency,
              effective: selectedPool.effectiveConcurrency
            }
          };
        });
        let statuses = withConcurrency(reconcile({
          projectId: id,
          summaries,
          store,
          lock: pipelineLock,
          projectBusy: Boolean(projectBusy),
          derivationAllowed: Boolean(derivationAllowed),
          nowDate: now()
        }));
        if (mutate) {
          await mutate({ id, paths, store, summaries, statuses });
          statuses = withConcurrency(reconcile({
            projectId: id,
            summaries,
            store,
            lock: pipelineLock,
            projectBusy: Boolean(projectBusy),
            derivationAllowed: Boolean(derivationAllowed),
            nowDate: now()
          }));
        }
        if (canonicalSha256(store.batches) !== before) {
          store.updatedAt = iso(now());
          await writeJsonAtomic(supervisorPath, validateSupervisorStore(store));
        }
        return { projectId: id, statuses };
      } catch (error) {
        if (error instanceof GalleryRevisionSupervisorError) throw error;
        fail('REVISION_SUPERVISOR_UNAVAILABLE', '返修批次状态暂时不可用', {
          status: 503,
          cause: error
        });
      } finally {
        await releasePipelineLock(supervisorLockPath, { token: guard.token });
      }
    });
  const withSnapshot = async (projectId, mutate = null) => {
    const id = requireProjectId(projectId);
    if (mutate) return runSnapshot(id, mutate);
    const existing = sharedSnapshots.get(id);
    if (existing) return existing;
    const current = runSnapshot(id);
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
      version: 1,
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

  const beginDispatch = async ({ projectId, batchId } = {}) => {
    const id = requireProjectId(projectId);
    const batch = requireBatchId(batchId);
    const preview = await getBatch({ projectId: id, batchId: batch });
    const admission = preview.kind === 'derivation' ? withDerivationAdmission : withProjectIdle;
    try {
      return await admission(id, async () => {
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
          record.dispatchAttempts += 1;
          record.dispatchedAt = iso(dispatchedAt);
          record.dispatchExpiresAt = new Date(dispatchedAt.getTime() + dispatchLeaseMs).toISOString();
          record.nextRetryAt = null;
          record.lastError = '';
          record.resumeRequested = false;
        });
        const status = snapshot.statuses.find((candidate) => candidate.batchId === batch);
        return Object.freeze({ ...status, resume });
      }, preview.kind === 'derivation' ? undefined : { action: 'dispatch-gallery-revision' });
    } catch (error) {
      if (error instanceof GalleryRevisionSupervisorError) throw error;
      if (error?.code === 'PROJECT_TASK_BUSY') {
        fail('REVISION_BATCH_NOT_READY', '项目后台任务正在执行，返修批次已保留等待');
      }
      throw error;
    }
  };

  const markManualHandoff = async ({ projectId, batchId } = {}) => {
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
      }
      record.updatedAt = iso(now());
    });
    return Object.freeze(snapshot.statuses.find((candidate) => candidate.batchId === batch));
  };

  const listPendingActions = async () => {
    const projects = await scanProjects();
    const actions = [];
    for (const project of projects) {
      const projectId = project?.metadata?.projectId;
      if (!projectId || !project.rootPath) continue;
      const snapshot = await listBatches({ projectId }).catch(() => null);
      if (!snapshot) continue;
      const candidate = snapshot.batches.find((batch) => (
        batch.status === 'queued' && batch.canDispatch === true
      ));
      if (!candidate) continue;
      actions.push(Object.freeze({
        projectId,
        batchId: candidate.batchId,
        kind: candidate.kind,
        action: 'dispatch'
      }));
    }
    return Object.freeze(actions);
  };
  return Object.freeze({
    listBatches,
    getBatch,
    beginDispatch,
    markManualHandoff,
    requestRedispatch,
    listPendingActions
  });
}
