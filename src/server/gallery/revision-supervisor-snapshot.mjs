import path from 'node:path';
import { readDerivationBatches, derivationExecutionAllowed, assertDerivationQueueMatches } from '../../../engine/scripts/lib/image-revision/derivation-batch-store.mjs';

import {
  acquirePipelineLock,
  canonicalSha256,
  readJsonFile,
  releasePipelineLock,
  writeJsonAtomic
} from '../../../engine/scripts/lib/pipeline_runtime.mjs';
import {
  ensureImageRevisionCache,
  getImageRevisionPaths
} from '../../../engine/scripts/lib/image-revision/paths.mjs';
import { readImagegenPoolState } from '../../../engine/scripts/lib/imagegen-pool-state.mjs';
import {
  MANAGED_IMAGEGEN_CONTROLLER_LEASE_MS,
  readManagedImagegenSessions
} from '../../../engine/scripts/lib/managed-imagegen-sessions.mjs';
import { IMAGEGEN_MANAGED_POOL_GENERATION } from '../imagegen-orchestrator-ticket.mjs';
import {
  makeEmptySupervisorStore,
  REVISION_SUPERVISOR_STORE_VERSION,
  summarizeRevisionBatches,
  validateSupervisorStore
} from './revision-supervisor-state.mjs';

const DERIVATION_CONCURRENCY = 4;
const WORKER_HEARTBEAT_LEASE_MS = 30_000;
const ACTIVE_MANAGED_STATES = new Set(['accepting', 'running', 'draining']);

const resolvedProjectRoot = (resolution, fail) => {
  const value = typeof resolution === 'string' ? resolution : resolution?.rootPath;
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')) {
    fail('REVISION_PROJECT_UNAVAILABLE', '返修项目根不可用', { status: 503 });
  }
  return path.resolve(value);
};

const managedOwnership = (managedSessions, nowDate) => {
  const ownedExecutionIds = new Set();
  const controllerHeartbeats = new Map();
  const activeControllerLanes = new Set();
  const controllerHeartbeatCutoff = nowDate.getTime() - MANAGED_IMAGEGEN_CONTROLLER_LEASE_MS;
  const workerHeartbeatCutoff = nowDate.getTime() - WORKER_HEARTBEAT_LEASE_MS;
  for (const [laneId, lane] of Object.entries(managedSessions?.lanes ?? {})) {
    const controller = lane.controller;
    if (controller?.heartbeatAt
      && Date.parse(controller.heartbeatAt) >= controllerHeartbeatCutoff
      && ACTIVE_MANAGED_STATES.has(controller.state)) {
      activeControllerLanes.add(laneId);
      for (const executionId of controller.activeExecutionIds ?? []) {
        ownedExecutionIds.add(executionId);
        controllerHeartbeats.set(executionId, controller.heartbeatAt);
      }
    }
    for (const worker of lane.workers ?? []) {
      if (worker.currentExecutionId && worker.heartbeatAt
        && Date.parse(worker.heartbeatAt) >= workerHeartbeatCutoff
        && ACTIVE_MANAGED_STATES.has(worker.state)) {
        ownedExecutionIds.add(worker.currentExecutionId);
      }
    }
  }
  return {
    ownedExecutionIds,
    controllerHeartbeats,
    activeControllerLanes
  };
};

export const createRevisionSupervisorSnapshotRunner = ({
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
  SupervisorError
}) => {
  const resolveRoot = async (projectId) => resolvedProjectRoot(
    await resolveProjectRoot(projectId),
    fail
  );

  const runSnapshot = (id, mutate = null, { admittedLane = null } = {}) => (
    withProjectSerial(id, async () => {
      const projectRoot = await resolveRoot(id);
      if (migrateProjectLayout !== null) {
        const migration = await migrateProjectLayout(projectRoot);
        if (migration?.deferred) {
          fail('REVISION_PROJECT_BUSY', '项目存储正在被活动任务占用，暂时无法读取图库任务', {
            status: 409
          });
        }
      }
      const paths = await ensureImageRevisionCache(getImageRevisionPaths(projectRoot));
      const supervisorPath = path.join(paths.revisionCacheDir, 'supervisor.json');
      const supervisorLockPath = path.join(paths.revisionCacheDir, '.supervisor.lock');
      const guard = await acquirePipelineLock(supervisorLockPath, {
        kind: 'gallery_revision_supervisor', key: id, leaseMode: 'transient'
      });
      try {
        const configured = await getGalleryConcurrency({ projectId: id });
        if (!Number.isInteger(configured) || configured < 1 || configured > 4) {
          fail('REVISION_SUPERVISOR_UNAVAILABLE', '图库任务并发配置无效', { status: 503 });
        }
        const [queue, progress, rawLock, rawStore, projectBusy, revisionAllowed,
          derivationAllowed, revisionPool, derivationPool, managedSessions] = await Promise.all([
          readQueue(paths),
          readProgress(paths),
          readLock(paths.pipelineLockPath),
          readJsonFile(supervisorPath, {
            fallback: makeEmptySupervisorStore(), label: '图库返修 supervisor', retries: 2
          }),
          Promise.resolve(hasActiveTask(id)),
          Promise.resolve(canDispatchLane(id, 'gallery-revision')),
          Promise.resolve(canDispatchLane(id, 'gallery-derivation')),
          readImagegenPoolState(paths.poolStatePath, configured),
          readImagegenPoolState(paths.derivationPoolStatePath, DERIVATION_CONCURRENCY, {
            preserveEffectiveOnIncrease: true
          }),
          readManagedImagegenSessions({
            projectRoot,
            projectId: id,
            poolGeneration: IMAGEGEN_MANAGED_POOL_GENERATION
          }).catch(() => null)
        ]);
        const transientOwner = rawLock?.leaseMode === 'transient'
          ? await classifyLockOwner(rawLock) : null;
        const pipelineLock = ['dead', 'identity_mismatch'].includes(transientOwner) ? null : rawLock;
        const storeNeedsUpgrade = rawStore?.version !== REVISION_SUPERVISOR_STORE_VERSION;
        const store = validateSupervisorStore(rawStore);
        const before = canonicalSha256(store);
        const summaries = summarizeRevisionBatches(queue, progress);
        const demands = await readDerivationBatches(paths);
        assertDerivationQueueMatches(demands, queue);
        for (const group of summaries.groups) {
          const demand = demands.batches.find((batch) => batch.batchId === group.batchId);
          if (demand) group.queueFingerprint = demand.requestFingerprint;
        }
        const ownership = managedOwnership(managedSessions, now());
        const laneAllowed = {
          revision: admittedLane === 'gallery-revision' || Boolean(revisionAllowed),
          derivation: admittedLane === 'gallery-derivation' || Boolean(derivationAllowed)
        };
        const reconcileStatuses = () => {
          return reconcile({
            projectId: id,
            summaries,
            store,
            lock: pipelineLock,
            projectBusy: Boolean(projectBusy),
            laneAllowed,
            ...ownership,
            nowDate: now()
          }).map((status) => {
            const pool = status.kind === 'derivation' ? derivationPool : revisionPool;
            return {
              ...status,
              ...(!derivationExecutionAllowed(demands, status.batchId) ? { canDispatch: false, canRedispatch: false } : {}),
              concurrency: {
                configured: pool.configuredConcurrency,
                effective: pool.effectiveConcurrency
              }
            };
          });
        };
        let statuses = reconcileStatuses();
        if (mutate) {
          await mutate({ id, paths, store, summaries, statuses });
          statuses = reconcileStatuses();
        }
        if (storeNeedsUpgrade || canonicalSha256(store) !== before) {
          store.updatedAt = now().toISOString();
          await writeJsonAtomic(supervisorPath, validateSupervisorStore(store));
        }
        return {
          projectId: id,
          statuses,
          derivationBatchIds: demands.batches.map((batch) => batch.batchId),
          activeControllerLanes: ownership.activeControllerLanes
        };
      } catch (error) {
        if (error instanceof SupervisorError) throw error;
        fail('REVISION_SUPERVISOR_UNAVAILABLE', '返修批次状态暂时不可用', {
          status: 503,
          cause: error
        });
      } finally {
        await releasePipelineLock(supervisorLockPath, { token: guard.token });
      }
    })
  );
  return Object.freeze({ resolveRoot, runSnapshot });
};
