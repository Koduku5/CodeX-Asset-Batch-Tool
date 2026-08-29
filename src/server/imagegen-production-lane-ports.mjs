import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import {
  createPooledImageGenerationCoordinatorCapability
} from '../../engine/scripts/lib/image-job/pooled-worker.mjs';
import {
  createPooledImageRevisionCoordinatorCapability
} from '../../engine/scripts/lib/image-revision/pooled-worker.mjs';
import { normalizeClaimFenceV1 } from '../../engine/scripts/lib/imagegen-claim-contract.mjs';
import {
  normalizeRecoveryFenceV1,
  recoveryFenceV1ToClaimFenceV1
} from './imagegen-recovery/contracts.mjs';
import { getImageRevisionPaths } from '../../engine/scripts/lib/image-revision/paths.mjs';
import { screenplayStoragePaths } from '../../engine/scripts/lib/project-storage-layout.mjs';
import { resolveProjectScreenplayRoot } from './project-storage/layout.mjs';
import { readProjectExecutionLease } from '../../engine/scripts/lib/pipeline_runtime.mjs';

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
  if (!adapter || [
    'claimNext', 'rehydrateClaim', 'settleCompleted', 'settleFailed', 'settleIsolated'
  ]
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

const exactRecoveryFence = ({ execution, fullFence, lane }) => {
  const normalized = normalizeRecoveryFenceV1(fullFence);
  if (normalized.projectId !== execution.projectId
    || normalized.projectRootIdentity !== execution.projectRootIdentity
    || normalized.lane !== lane
    || normalized.executionId !== execution.executionId) {
    const error = new Error(`${lane} recovery fence crossed the production lane scope`);
    error.code = 'RECOVERY_FENCE_MISMATCH';
    throw error;
  }
  return normalized;
};

const recoveredPublication = ({ fullFence, claim, receipt }) => {
  if (claim?.state?.stableState !== 'completed' || receipt?.stableState !== 'image_recorded'
    || typeof receipt.pngSha256 !== 'string') {
    return Object.freeze({
      state: 'not_completed',
      fullFence,
      pngSha256: receipt?.pngSha256 ?? null
    });
  }
  return Object.freeze({
    state: 'completed',
    fullFence,
    pngSha256: receipt.pngSha256
  });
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
    rehydrateExecution: async ({ identities }) => {
      const first = identities?.[0];
      if (!first || identities.some((identity) => identity.projectId !== first.projectId
        || identity.projectRootIdentity !== first.projectRootIdentity
        || identity.executionId !== first.executionId
        || identity.lane !== 'generation')) {
        throw new Error('generation persisted identities crossed one execution scope');
      }
      const project = await projectRecord(resolveProject, first.projectId);
      if (project.identity !== first.projectRootIdentity) {
        const error = new Error('generation persisted claim crossed the current project-root identity');
        error.code = 'PROJECT_ROOT_IDENTITY_CONFLICT';
        throw error;
      }
      const cacheDir = await resolveProjectScreenplayRoot(project.rootPath);
      const lease = await readProjectExecutionLease(cacheDir);
      if (lease !== null && (lease.executionId !== first.executionId
        || lease.owner !== 'builtin-imagegen')) {
        const error = new Error('generation persisted claim crossed the project execution lease');
        error.code = 'EXECUTION_ID_MISMATCH';
        throw error;
      }
      return Object.freeze({
        lane: 'generation',
        projectId: first.projectId,
        projectRoot: project.rootPath,
        projectRootIdentity: project.identity,
        projectStateRoot: await resolveProjectStateRoot(project.rootPath),
        projectName: project.metadata?.displayName ?? first.projectId,
        executionId: first.executionId,
        workerCount: Math.max(...identities.map((identity) => identity.slot)),
        recoveredExecution: true,
        executionLease: lease === null ? null : Object.freeze({
          projectId: first.projectId,
          cacheDir,
          executionId: lease.executionId,
          owner: lease.owner,
          token: lease.token,
          startedAt: lease.startedAt,
          phase: lease.phase,
          taskId: lease.taskId
        })
      });
    },
    rehydrateClaim: async ({ execution, claimFence }) => requireQueueItemKey(
      await worker.rehydrateClaim({
        root: execution.projectRoot,
        executionId: execution.executionId,
        slot: claimFence.slot,
        claimFence: exactLaneFence({
          execution,
          slot: claimFence.slot,
          claimFence,
          lane: 'generation'
        })
      }),
      'generation recovery'
    ),
    settleCompleted: ({
      execution,
      slot,
      claimFence,
      generatedPath,
      generatedImageRoot,
      sessionRoots,
      verifyFenceInTransaction = null
    }) => worker.settleCompleted({
      root: execution.projectRoot,
      executionId: execution.executionId,
      slot,
      claimFence: exactLaneFence({ execution, slot, claimFence, lane: 'generation' }),
      generatedPath,
      generatedImageRoot,
      sessionRoots,
      verifyFenceInTransaction
    }),
    settleFailed: ({ execution, slot, claimFence, errorCode }) => worker.settleFailed({
      root: execution.projectRoot,
      executionId: execution.executionId,
      slot,
      claimFence: exactLaneFence({ execution, slot, claimFence, lane: 'generation' }),
      errorCode: safeErrorCode(errorCode)
    }),
    settleIsolated: ({ execution, slot, claimFence, errorCode }) => worker.settleIsolated({
      root: execution.projectRoot,
      executionId: execution.executionId,
      slot,
      claimFence: exactLaneFence({ execution, slot, claimFence, lane: 'generation' }),
      errorCode: safeErrorCode(errorCode)
    }),
    commitRecovered: async ({
      execution,
      fullFence,
      receipt,
      generatedImageRoot,
      sessionRoots,
      verifyFenceInTransaction
    }) => {
      const exact = exactRecoveryFence({ execution, fullFence, lane: 'generation' });
      let transactionFenceToken = null;
      await worker.settleCompleted({
        root: execution.projectRoot,
        executionId: execution.executionId,
        slot: exact.slot,
        claimFence: recoveryFenceV1ToClaimFenceV1(exact),
        generatedPath: receipt.savedPath,
        generatedImageRoot,
        sessionRoots,
        verifyFenceInTransaction: async () => {
          transactionFenceToken = await verifyFenceInTransaction(exact);
        }
      });
      return Object.freeze({
        transactionFenceToken,
        pngSha256: receipt.pngSha256,
        publicationEvidence: Object.freeze({ lane: 'generation' })
      });
    },
    inspectPublication: ({ fullFence, claim, receipt }) => recoveredPublication({
      fullFence: normalizeRecoveryFenceV1(fullFence), claim, receipt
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
      if (execution?.recoveredExecution === true && lease === null) {
        return Object.freeze({
          released: true,
          alreadyReleased: true,
          executionId: execution.executionId
        });
      }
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
    rehydrateExecution: async ({ identities }) => {
      const first = identities?.[0];
      if (!first || identities.some((identity) => identity.projectId !== first.projectId
        || identity.projectRootIdentity !== first.projectRootIdentity
        || identity.executionId !== first.executionId
        || identity.lane !== lane)) {
        throw new Error(`${lane} persisted identities crossed one execution scope`);
      }
      const project = await projectRecord(resolveProject, first.projectId);
      if (project.identity !== first.projectRootIdentity) {
        const error = new Error(`${lane} persisted claim crossed the current project-root identity`);
        error.code = 'PROJECT_ROOT_IDENTITY_CONFLICT';
        throw error;
      }
      const batchId = `rev-batch-${first.executionId.slice('execution-'.length)}`;
      return Object.freeze({
        lane,
        projectId: first.projectId,
        projectRoot: project.rootPath,
        projectRootIdentity: project.identity,
        projectStateRoot: await resolveProjectStateRoot(project.rootPath, lane),
        projectName: project.metadata?.displayName ?? first.projectId,
        executionId: first.executionId,
        batchId,
        concurrency: 4,
        workerCount: Math.max(...identities.map((identity) => identity.slot)),
        recoveredExecution: true
      });
    },
    rehydrateClaim: async ({ execution, claimFence }) => requireQueueItemKey(
      await worker.rehydrateClaim({
        root: execution.projectRoot,
        executionId: execution.executionId,
        batchId: execution.batchId,
        slot: claimFence.slot,
        concurrency: execution.concurrency,
        claimFence: exactLaneFence({
          execution,
          slot: claimFence.slot,
          claimFence,
          lane
        })
      }),
      `${lane} recovery`
    ),
    settleCompleted: ({
      execution,
      slot,
      claimFence,
      generatedPath,
      generatedImageRoot,
      sessionRoots,
      verifyFenceInTransaction = null
    }) => worker.settleCompleted({
      root: execution.projectRoot,
      executionId: execution.executionId,
      batchId: execution.batchId,
      slot,
      concurrency: execution.concurrency,
      claimFence: exactLaneFence({ execution, slot, claimFence, lane }),
      generatedPath,
      generatedImageRoot,
      sessionRoots,
      verifyFenceInTransaction
    }),
    settleFailed: ({ execution, slot, claimFence, errorCode }) => worker.settleFailed({
      root: execution.projectRoot,
      executionId: execution.executionId,
      batchId: execution.batchId,
      slot,
      concurrency: execution.concurrency,
      claimFence: exactLaneFence({ execution, slot, claimFence, lane }),
      errorCode: safeErrorCode(errorCode)
    }),
    settleIsolated: ({ execution, slot, claimFence, errorCode }) => worker.settleIsolated({
      root: execution.projectRoot,
      executionId: execution.executionId,
      batchId: execution.batchId,
      slot,
      concurrency: execution.concurrency,
      claimFence: exactLaneFence({ execution, slot, claimFence, lane }),
      errorCode: safeErrorCode(errorCode)
    }),
    commitRecovered: async ({
      execution,
      fullFence,
      receipt,
      generatedImageRoot,
      sessionRoots,
      verifyFenceInTransaction
    }) => {
      const exact = exactRecoveryFence({ execution, fullFence, lane });
      let transactionFenceToken = null;
      await worker.settleCompleted({
        root: execution.projectRoot,
        executionId: execution.executionId,
        batchId: execution.batchId,
        slot: exact.slot,
        concurrency: execution.concurrency,
        claimFence: recoveryFenceV1ToClaimFenceV1(exact),
        generatedPath: receipt.savedPath,
        generatedImageRoot,
        sessionRoots,
        verifyFenceInTransaction: async () => {
          transactionFenceToken = await verifyFenceInTransaction(exact);
        }
      });
      return Object.freeze({
        transactionFenceToken,
        pngSha256: receipt.pngSha256,
        publicationEvidence: Object.freeze({ lane, batchId: execution.batchId })
      });
    },
    inspectPublication: ({ fullFence, claim, receipt }) => recoveredPublication({
      fullFence: normalizeRecoveryFenceV1(fullFence), claim, receipt
    })
  });
};

export const createImagegenProductionLanePorts = (options = {}) => Object.freeze([
  createGenerationImagegenLanePort(options),
  createGalleryImagegenLanePort({ ...options, lane: 'gallery-revision' }),
  createGalleryImagegenLanePort({ ...options, lane: 'gallery-derivation' })
]);

export const IMAGEGEN_PRODUCTION_LANES = LANES;
