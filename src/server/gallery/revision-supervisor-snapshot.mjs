import path from 'node:path';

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
import { readManagedImagegenSessions } from '../../../engine/scripts/lib/managed-imagegen-sessions.mjs';
import {
  makeEmptySupervisorStore,
  summarizeRevisionBatches,
  validateSupervisorStore
} from './revision-supervisor-state.mjs';

const DERIVATION_CONCURRENCY = 4;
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
  const heartbeatCutoff = nowDate.getTime() - 30_000;
  for (const lane of Object.values(managedSessions?.lanes ?? {})) {
    const controller = lane.controller;
    if (controller?.heartbeatAt
      && Date.parse(controller.heartbeatAt) >= heartbeatCutoff
      && ACTIVE_MANAGED_STATES.has(controller.state)) {
      for (const executionId of controller.activeExecutionIds ?? []) {
        ownedExecutionIds.add(executionId);
        controllerHeartbeats.set(executionId, controller.heartbeatAt);
      }
    }
    for (const worker of lane.workers ?? []) {
      if (worker.currentExecutionId && worker.heartbeatAt
        && Date.parse(worker.heartbeatAt) >= heartbeatCutoff
        && ACTIVE_MANAGED_STATES.has(worker.state)) {
        ownedExecutionIds.add(worker.currentExecutionId);
      }
    }
  }
  return {
    ownedExecutionIds,
    controllerHeartbeats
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
          readManagedImagegenSessions({ projectRoot, projectId: id }).catch(() => null)
        ]);
        const transientOwner = rawLock?.leaseMode === 'transient'
          ? await classifyLockOwner(rawLock) : null;
        const pipelineLock = ['dead', 'identity_mismatch'].includes(transientOwner) ? null : rawLock;
        const storeNeedsUpgrade = rawStore?.version !== 2;
        const store = validateSupervisorStore(rawStore);
        const before = canonicalSha256(store);
        const summaries = summarizeRevisionBatches(queue, progress);
        const ownership = managedOwnership(managedSessions, now());
        const laneAllowed = {
          revision: admittedLane === 'gallery-revision' || Boolean(revisionAllowed),
          derivation: admittedLane === 'gallery-derivation' || Boolean(derivationAllowed)
        };
        const reconcileStatuses = () => reconcile({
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
            concurrency: {
              configured: pool.configuredConcurrency,
              effective: pool.effectiveConcurrency
            }
          };
        });
        let statuses = reconcileStatuses();
        if (mutate) {
          await mutate({ id, paths, store, summaries, statuses });
          statuses = reconcileStatuses();
        }
        if (storeNeedsUpgrade || canonicalSha256(store) !== before) {
          store.updatedAt = now().toISOString();
          await writeJsonAtomic(supervisorPath, validateSupervisorStore(store));
        }
        return { projectId: id, statuses };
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
