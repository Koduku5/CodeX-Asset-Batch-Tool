import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import {
  createPooledImageGenerationCoordinatorCapability
} from '../../engine/scripts/lib/image-job/pooled-worker.mjs';
import {
  createPooledImageRevisionCoordinatorCapability
} from '../../engine/scripts/lib/image-revision/pooled-worker.mjs';
import { normalizeClaimFenceV1 } from '../../engine/scripts/lib/imagegen-claim-contract.mjs';
import { getImageRevisionPaths } from '../../engine/scripts/lib/image-revision/paths.mjs';
import { screenplayStoragePaths } from '../../engine/scripts/lib/project-storage-layout.mjs';
import { resolveProjectScreenplayRoot } from './project-storage/layout.mjs';

const LANES = Object.freeze([
  'generation',
  'gallery-revision',
  'gallery-derivation'
]);

const safeErrorCode = (value) => {
  const normalized = String(value ?? 'ATTEMPT_FAILED')
    .toUpperCase()
    .replace(/[^A-Z0-9_]/gu, '_')
    .replace(/^_+|_+$/gu, '')
    .slice(0, 128);
  return normalized || 'ATTEMPT_FAILED';
};

const requireSupervisor = (service, methods, label) => {
  if (!service || methods.some((method) => typeof service[method] !== 'function')) {
    throw new TypeError(`${label} does not expose the production coordinator port`);
  }
  return service;
};

const requireProjectResolver = (resolveProjectRecord) => {
  if (typeof resolveProjectRecord !== 'function') {
    throw new TypeError('resolveProjectRecord must be a function');
  }
  return resolveProjectRecord;
};

const projectRecord = async (resolveProjectRecord, projectId) => {
  const project = await resolveProjectRecord(projectId);
  if (!project || project.metadata?.projectId !== projectId
    || typeof project.rootPath !== 'string' || typeof project.identity !== 'string') {
    throw new Error('production ImageGen project resolution is stale');
  }
  return project;
};

const generationStateRoot = async (root) => {
  const screenplayRoot = await resolveProjectScreenplayRoot(root);
  const stateRoot = join(screenplayStoragePaths(screenplayRoot).builtinGeneration, 'app-server');
  await mkdir(stateRoot, { recursive: true });
  return stateRoot;
};

const galleryStateRoot = async (root, lane) => {
  const stateRoot = join(getImageRevisionPaths(root).revisionCacheDir, 'app-server', lane);
  await mkdir(stateRoot, { recursive: true });
  return stateRoot;
};

const requireQueueItemKey = (result, label) => {
  if (result.done === true) return result;
  if (typeof result.queueItemKey !== 'string' || !result.queueItemKey.trim()) {
    throw new Error(`${label} pooled worker did not return its durable queue item key`);
  }
  return result;
};

const requireWorkerAdapter = (adapter, label) => {
  if (!adapter || ['claimNext', 'settleCompleted', 'settleFailed']
    .some((method) => typeof adapter[method] !== 'function')) {
    throw new TypeError(`${label} worker adapter does not expose the coordinator contract`);
  }
  return adapter;
};

const rejectLegacyWorkerInjection = (options, label) => {
  for (const property of ['startWorker', 'completeWorker', 'failWorker']) {
    if (Object.hasOwn(options, property)) {
      throw new TypeError(
        `${label} ${property} injection is disabled; tests must use testOnlyWorkerAdapter`
      );
    }
  }
};

const exactLaneFence = ({ execution, slot, claimFence, lane }) => {
  const normalized = normalizeClaimFenceV1(claimFence);
  if (normalized.projectId !== execution.projectId
    || normalized.lane !== lane
    || normalized.executionId !== execution.executionId
    || normalized.slot !== slot) {
    const error = new Error(`${lane} claim fence crossed the production lane scope`);
    error.code = 'CLAIM_FENCE_SCOPE_MISMATCH';
    throw error;
  }
  return normalized;
};

export const createGenerationImagegenLanePort = (options = {}) => {
  rejectLegacyWorkerInjection(options, 'generation');
  const {
    builtinGenerationSupervisor,
    resolveProjectRecord,
    releaseProjectExecution,
    renewProjectExecution,
    testOnlyWorkerAdapter,
    resolveProjectStateRoot = generationStateRoot
  } = options;
  const supervisor = requireSupervisor(
    builtinGenerationSupervisor,
    ['listPendingActions', 'prepareManagedDispatch'],
    'builtinGenerationSupervisor'
  );
  const resolveProject = requireProjectResolver(resolveProjectRecord);
  if (typeof resolveProjectStateRoot !== 'function'
    || typeof releaseProjectExecution !== 'function'
    || typeof renewProjectExecution !== 'function') {
    throw new TypeError(
      'generation state-root resolver and project-execution lease operations must be functions'
    );
  }
  const worker = requireWorkerAdapter(
    testOnlyWorkerAdapter ?? createPooledImageGenerationCoordinatorCapability(),
    'generation'
  );
  return Object.freeze({
    lane: 'generation',
    listPendingExecutions: async () => (
      (await supervisor.listPendingActions({ consumer: 'app-server-sidecar' })).map((action) => (
        Object.freeze({
          ...action,
          actionKey: `${action.projectId}:${action.runId}`
        })
      ))
    ),
    beginExecution: async (action) => {
      // Resolve every fallible read-only dependency before acquiring the
      // project execution lease. Once acquired, any remaining identity error
      // must release that exact lease instead of leaking account admission.
      const project = await projectRecord(resolveProject, action.projectId);
      const projectStateRoot = await resolveProjectStateRoot(project.rootPath);
      const execution = await supervisor.prepareManagedDispatch(action);
      try {
        if (execution.projectRoot !== project.rootPath
          || execution.projectRootIdentity !== project.identity) {
          throw new Error('generation execution crossed the resolved project-root fence');
        }
        return Object.freeze({
          ...execution,
          lane: 'generation',
          projectName: project.metadata?.displayName
            ?? execution.projectName
            ?? action.projectId,
          projectStateRoot,
          // Account capacity is authoritative; project configuration remains a
          // per-execution preference but may never create more than four slots.
          workerCount: Math.max(1, Math.min(4, execution.workerCount))
        });
      } catch (error) {
        const lease = execution?.executionLease;
        if (lease) {
          try {
            const released = await releaseProjectExecution(lease);
            if (released !== true && released !== false) throw new Error(
              'generation execution lease changed before preparation rollback'
            );
          } catch (releaseError) {
            error.protectedRecovery = true;
            error.executionReleaseError = releaseError;
          }
        }
        throw error;
      }
    },
    claimNext: async ({ execution, slot, claimFence }) => requireQueueItemKey(
      await worker.claimNext({
        root: execution.projectRoot,
        executionId: execution.executionId,
        slot,
        claimFence: exactLaneFence({ execution, slot, claimFence, lane: 'generation' })
      }),
      'generation'
    ),
    settleCompleted: ({
      execution,
      slot,
      claimFence,
      generatedPath,
      generatedImageRoot,
      sessionRoots
    }) => worker.settleCompleted({
      root: execution.projectRoot,
      executionId: execution.executionId,
      slot,
      claimFence: exactLaneFence({ execution, slot, claimFence, lane: 'generation' }),
      generatedPath,
      generatedImageRoot,
      sessionRoots
    }),
    settleFailed: ({ execution, slot, claimFence, errorCode }) => worker.settleFailed({
      root: execution.projectRoot,
      executionId: execution.executionId,
      slot,
      claimFence: exactLaneFence({ execution, slot, claimFence, lane: 'generation' }),
      errorCode: safeErrorCode(errorCode)
    }),
    renewExecution: async ({ execution }) => {
      const lease = execution?.executionLease;
      if (!lease || lease.projectId !== execution.projectId
        || lease.executionId !== execution.executionId
        || lease.owner !== 'builtin-imagegen') {
        throw new Error('generation execution lease is missing or crossed its identity fence');
      }
      const renewed = await renewProjectExecution(lease);
      if (!renewed || renewed.projectId !== execution.projectId
        || renewed.executionId !== execution.executionId
        || renewed.owner !== 'builtin-imagegen') {
        throw new Error('generation execution lease renewal crossed its identity fence');
      }
      return Object.freeze({ ...execution, executionLease: renewed });
    },
    finishExecution: async ({ execution }) => {
      const lease = execution?.executionLease;
      if (!lease || lease.projectId !== execution.projectId
        || lease.executionId !== execution.executionId
        || lease.owner !== 'builtin-imagegen') {
        throw new Error('generation execution lease is missing or crossed its identity fence');
      }
      let exactLease;
      try {
        exactLease = await renewProjectExecution(lease);
      } catch (renewalError) {
        // A lock rotation may have committed its new token before cleanup of
        // the mutation guard reports failure. If it did not rotate (or the
        // prior release already removed the lock), exact release of the last
        // known token is either successful or idempotently absent. A replaced
        // identity still throws and remains protected for recovery.
        try {
          const fallbackReleased = await releaseProjectExecution(lease);
          if (fallbackReleased === true || fallbackReleased === false) {
            return Object.freeze({
              released: true,
              alreadyReleased: fallbackReleased === false,
              executionId: execution.executionId
            });
          }
        } catch (releaseError) {
          renewalError.releaseError = releaseError;
        }
        throw renewalError;
      }
      if (!exactLease || exactLease.projectId !== execution.projectId
        || exactLease.executionId !== execution.executionId
        || exactLease.owner !== 'builtin-imagegen') {
        throw new Error('generation final lease reconciliation crossed its identity fence');
      }
      const released = await releaseProjectExecution(exactLease);
      if (released !== true && released !== false) {
        throw new Error('generation execution lease release returned an invalid result');
      }
      return Object.freeze({
        released: true,
        alreadyReleased: released === false,
        executionId: execution.executionId
      });
    }
  });
};

const galleryExecutionId = (batchId) => `execution-${batchId.slice('rev-batch-'.length)}`;

export const createGalleryImagegenLanePort = (options = {}) => {
  rejectLegacyWorkerInjection(options, 'Gallery');
  const {
    lane,
    galleryRevisionSupervisor,
    resolveProjectRecord,
    testOnlyWorkerAdapter,
    resolveProjectStateRoot = galleryStateRoot
  } = options;
  if (!['gallery-revision', 'gallery-derivation'].includes(lane)) {
    throw new TypeError('Gallery production lane must be revision or derivation');
  }
  const supervisor = requireSupervisor(
    galleryRevisionSupervisor,
    ['listPendingActions', 'beginManagedDispatch'],
    'galleryRevisionSupervisor'
  );
  const resolveProject = requireProjectResolver(resolveProjectRecord);
  if (typeof resolveProjectStateRoot !== 'function') {
    throw new TypeError('Gallery resolveProjectStateRoot must be a function');
  }
  const worker = requireWorkerAdapter(
    testOnlyWorkerAdapter ?? createPooledImageRevisionCoordinatorCapability(),
    'Gallery'
  );
  return Object.freeze({
    lane,
    listPendingExecutions: async () => (
      (await supervisor.listPendingActions({ consumer: 'app-server-sidecar' }))
        .filter((action) => action.lane === lane)
        .map((action) => Object.freeze({
          ...action,
          actionKey: `${action.projectId}:${action.batchId}`
        }))
    ),
    beginExecution: async (action) => {
      const [status, project] = await Promise.all([
        supervisor.beginManagedDispatch(action),
        projectRecord(resolveProject, action.projectId)
      ]);
      const configured = status.concurrency?.configured
        ?? (lane === 'gallery-derivation' ? 4 : 3);
      const available = Math.max(1, (status.pending ?? 0) + (status.active ?? 0));
      return Object.freeze({
        lane,
        projectId: action.projectId,
        projectRoot: project.rootPath,
        projectRootIdentity: project.identity,
        projectStateRoot: await resolveProjectStateRoot(project.rootPath, lane),
        projectName: project.metadata?.displayName ?? action.projectId,
        executionId: galleryExecutionId(action.batchId),
        batchId: action.batchId,
        concurrency: configured,
        workerCount: Math.max(1, Math.min(4, configured, available))
      });
    },
    claimNext: async ({ execution, slot, claimFence }) => requireQueueItemKey(
      await worker.claimNext({
        root: execution.projectRoot,
        executionId: execution.executionId,
        batchId: execution.batchId,
        slot,
        concurrency: execution.concurrency,
        claimFence: exactLaneFence({ execution, slot, claimFence, lane })
      }),
      lane
    ),
    settleCompleted: ({
      execution,
      slot,
      claimFence,
      generatedPath,
      generatedImageRoot,
      sessionRoots
    }) => worker.settleCompleted({
      root: execution.projectRoot,
      executionId: execution.executionId,
      batchId: execution.batchId,
      slot,
      concurrency: execution.concurrency,
      claimFence: exactLaneFence({ execution, slot, claimFence, lane }),
      generatedPath,
      generatedImageRoot,
      sessionRoots
    }),
    settleFailed: ({ execution, slot, claimFence, errorCode }) => worker.settleFailed({
      root: execution.projectRoot,
      executionId: execution.executionId,
      batchId: execution.batchId,
      slot,
      concurrency: execution.concurrency,
      claimFence: exactLaneFence({ execution, slot, claimFence, lane }),
      errorCode: safeErrorCode(errorCode)
    })
  });
};

export const createImagegenProductionLanePorts = (options = {}) => Object.freeze([
  createGenerationImagegenLanePort(options),
  createGalleryImagegenLanePort({ ...options, lane: 'gallery-revision' }),
  createGalleryImagegenLanePort({ ...options, lane: 'gallery-derivation' })
]);

export const IMAGEGEN_PRODUCTION_LANES = LANES;
