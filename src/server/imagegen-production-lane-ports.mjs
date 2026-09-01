import { mkdir } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  createPooledImageGenerationCoordinatorCapability
} from '../../engine/scripts/lib/image-job/pooled-worker.mjs';
import {
  createPooledImageRevisionCoordinatorCapability
} from '../../engine/scripts/lib/image-revision/pooled-worker.mjs';
import { normalizeClaimFenceV1 } from '../../engine/scripts/lib/imagegen-claim-contract.mjs';
import {
  claimAndRecordImageGenerationStart,
  requireQueueItemKey
} from './imagegen-production-claim-start.mjs';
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

const PNG_SHA256 = /^[0-9a-f]{64}$/u;

const requirePngSha256 = (value, label = 'PNG SHA-256') => {
  if (!PNG_SHA256.test(value)) {
    throw new TypeError(`${label} must be a lowercase SHA-256 digest`);
  }
  return value;
};

const formalOutputHashConflict = (message) => {
  const error = new Error(message);
  error.code = 'FORMAL_OUTPUT_HASH_CONFLICT';
  error.reasonCode = 'FORMAL_OUTPUT_HASH_CONFLICT';
  error.protectedRecovery = true;
  return error;
};

const settlementPngSha256 = (settlement) => (
  settlement?.pngSha256
  ?? settlement?.completed?.pngSha256
  ?? settlement?.recovered?.pngSha256
  ?? null
);

const assertSettlementPngSha256 = (settlement, expectedPngSha256) => {
  const actual = settlementPngSha256(settlement);
  if (actual !== expectedPngSha256) {
    throw formalOutputHashConflict(
      'pooled worker 未证明正式落库 PNG 与官方回执 SHA-256 完全一致'
    );
  }
  return actual;
};

const settlementRecoveryJournalEvidence = (settlement, expectedPngSha256) => {
  const evidence = settlement?.recoveryJournalEvidence
    ?? settlement?.completed?.recoveryJournalEvidence
    ?? settlement?.recovered?.recoveryJournalEvidence
    ?? null;
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)
    || Object.keys(evidence).sort().join('\0') !== ['pngSha256', 'stagedPath'].join('\0')
    || typeof evidence.stagedPath !== 'string' || !isAbsolute(evidence.stagedPath)
    || requirePngSha256(evidence.pngSha256, 'publication staged PNG SHA-256')
      !== expectedPngSha256) {
    throw formalOutputHashConflict(
      'pooled worker 未返回与正式落库 PNG 一致的原子恢复阶段证据'
    );
  }
  return Object.freeze({
    stagedPath: evidence.stagedPath,
    pngSha256: evidence.pngSha256
  });
};

const withLanePublicationEnvelope = ({
  withProjectIntegrityClear,
  expectedPngSha256,
  publicationEvidence
}) => {
  if (withProjectIntegrityClear === null || withProjectIntegrityClear === undefined) {
    return withProjectIntegrityClear;
  }
  if (typeof withProjectIntegrityClear !== 'function') {
    throw new TypeError('withProjectIntegrityClear must be a function');
  }
  return (operation) => withProjectIntegrityClear(async (publicationAuthority) => {
    const publication = await operation(publicationAuthority);
    const pngSha256 = assertSettlementPngSha256(publication, expectedPngSha256);
    return Object.freeze({
      ...publication,
      pngSha256,
      recoveryJournalEvidence: settlementRecoveryJournalEvidence(
        publication,
        pngSha256
      ),
      publicationEvidence
    });
  });
};

const requireRecoveryStagedEvidence = (staged, receipt) => {
  const expected = requirePngSha256(
    receipt?.pngSha256,
    'recovery receipt PNG SHA-256'
  );
  if (!staged || typeof staged !== 'object'
    || typeof staged.stagedPath !== 'string' || !staged.stagedPath
    || requirePngSha256(staged.pngSha256, 'recovery staged PNG SHA-256') !== expected) {
    throw formalOutputHashConflict(
      '恢复提交缺少与官方回执一致的封存 PNG 证据'
    );
  }
  return staged;
};

const recoveryEvidenceConflict = (reasonCode, message) => {
  const error = new Error(message);
  error.code = 'IMAGEGEN_RECOVERY_INTEGRITY_CONFLICT';
  error.reasonCode = reasonCode;
  error.integrityConflict = true;
  error.protectedRecovery = true;
  return error;
};

const requireRecoveryVerifiedEvidence = ({ evidenceSummary, receipt, staged }) => {
  const keys = [
    'threadId',
    'turnId',
    'itemId',
    'promptSha256',
    'sourceImageFingerprint',
    'referenceFingerprints',
    'stagedPath',
    'pngSha256'
  ];
  if (!evidenceSummary || typeof evidenceSummary !== 'object'
    || Array.isArray(evidenceSummary)
    || Object.getPrototypeOf(evidenceSummary) !== Object.prototype
    || Reflect.ownKeys(evidenceSummary).some((key) => typeof key !== 'string')
    || Object.keys(evidenceSummary).sort().join('\0') !== keys.sort().join('\0')) {
    throw recoveryEvidenceConflict(
      'INVOCATION_RECEIPT_CONFLICT',
      '恢复提交缺少 exact thread/turn/item 与 Prompt/输入指纹证据'
    );
  }
  for (const [field, reasonCode] of [
    ['threadId', 'THREAD_ID_MISMATCH'],
    ['turnId', 'TURN_ID_MISMATCH'],
    ['itemId', 'ITEM_ID_MISMATCH']
  ]) {
    if (evidenceSummary[field] !== receipt?.[field]) {
      throw recoveryEvidenceConflict(
        reasonCode,
        `恢复提交 ${field} 与不可变调用回执不一致`
      );
    }
  }
  if (evidenceSummary.promptSha256 !== receipt?.promptSha256
    || !PNG_SHA256.test(evidenceSummary.promptSha256)) {
    throw recoveryEvidenceConflict(
      'PROMPT_EVIDENCE_MISMATCH',
      '恢复提交 Prompt SHA-256 与不可变调用回执不一致'
    );
  }
  if (!isDeepStrictEqual(
    evidenceSummary.sourceImageFingerprint,
    receipt?.sourceImageFingerprint
  )) {
    throw recoveryEvidenceConflict(
      'SOURCE_FINGERPRINT_CHANGED',
      '恢复提交来源图指纹与不可变调用回执不一致'
    );
  }
  if (!isDeepStrictEqual(
    evidenceSummary.referenceFingerprints,
    receipt?.referenceFingerprints
  )) {
    throw recoveryEvidenceConflict(
      'REFERENCE_FINGERPRINT_CHANGED',
      '恢复提交参考图指纹与不可变调用回执不一致'
    );
  }
  if (evidenceSummary.stagedPath !== staged.stagedPath
    || evidenceSummary.pngSha256 !== staged.pngSha256) {
    throw recoveryEvidenceConflict(
      'PNG_SHA256_MISMATCH',
      '恢复提交的 verified evidence 与 exact staged PNG 不一致'
    );
  }
  return evidenceSummary;
};

const recoveryPromptEvidence = ({ assetKey, claimType, exactFence, receipt }) => ({
  version: 1,
  kind: 'imagegen-revised-prompt-evidence',
  claimType,
  claimId: assetKey,
  nonce: exactFence.nonce,
  sessionId: basename(dirname(receipt.savedPath)),
  callId: basename(receipt.savedPath, extname(receipt.savedPath)),
  eventTimestamp: receipt.imageCompletedAt,
  savedImageSha256: receipt.pngSha256,
  revisedPrompt: receipt.revisedPrompt
});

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
    claimNext: ({ execution, slot, claimFence }) => claimAndRecordImageGenerationStart({
      claim: () => worker.claimNext({
        root: execution.projectRoot,
        executionId: execution.executionId,
        slot,
        claimFence: exactLaneFence({ execution, slot, claimFence, lane: 'generation' })
      }),
      label: 'generation',
      cacheDir: () => resolveProjectScreenplayRoot(execution.projectRoot),
      lane: 'generation'
    }),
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
    activateDirectedRetry: async ({
      execution,
      queueItemKey,
      previousClaimFence,
      claimFence
    }) => {
      if (typeof worker.activateDirectedRetry !== 'function') {
        throw new Error('generation worker does not expose directed retry authority');
      }
      const replacement = exactLaneFence({
        execution,
        slot: claimFence?.slot,
        claimFence,
        lane: 'generation'
      });
      const previous = exactLaneFence({
        execution,
        slot: replacement.slot,
        claimFence: previousClaimFence,
        lane: 'generation'
      });
      return requireQueueItemKey(await worker.activateDirectedRetry({
        root: execution.projectRoot,
        executionId: execution.executionId,
        slot: replacement.slot,
        queueItemKey,
        previousClaimFence: previous,
        claimFence: replacement
      }), 'generation directed retry');
    },
    settleCompleted: async ({
      execution,
      slot,
      claimFence,
      generatedPath,
      pngSha256,
      generatedImageRoot,
      sessionRoots,
      verifyFenceInTransaction = null,
      withProjectIntegrityClear = null
    }) => {
      const expectedPngSha256 = requirePngSha256(pngSha256);
      const settlement = await worker.settleCompleted({
        root: execution.projectRoot,
        executionId: execution.executionId,
        slot,
        claimFence: exactLaneFence({ execution, slot, claimFence, lane: 'generation' }),
        generatedPath,
        expectedPngSha256,
        generatedImageRoot,
        sessionRoots,
        verifyFenceInTransaction,
        withProjectIntegrityClear: withLanePublicationEnvelope({
          withProjectIntegrityClear,
          expectedPngSha256,
          publicationEvidence: Object.freeze({ lane: 'generation' })
        })
      });
      const actualPngSha256 = assertSettlementPngSha256(
        settlement,
        expectedPngSha256
      );
      return Object.freeze({
        ...settlement,
        pngSha256: actualPngSha256,
        recoveryJournalEvidence: settlementRecoveryJournalEvidence(
          settlement,
          actualPngSha256
        ),
        publicationEvidence: Object.freeze({ lane: 'generation' })
      });
    },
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
      assetKey,
      receipt,
      staged,
      evidenceSummary,
      generatedImageRoot,
      sessionRoots,
      verifyFenceInTransaction,
      withProjectIntegrityClear = null
    }) => {
      const exact = exactRecoveryFence({ execution, fullFence, lane: 'generation' });
      const exactStaged = requireRecoveryStagedEvidence(staged, receipt);
      requireRecoveryVerifiedEvidence({ evidenceSummary, receipt, staged: exactStaged });
      let transactionFenceToken = null;
      const settlement = await worker.settleCompleted({
        root: execution.projectRoot,
        executionId: execution.executionId,
        slot: exact.slot,
        claimFence: recoveryFenceV1ToClaimFenceV1(exact),
        generatedPath: receipt.savedPath,
        publicationSourcePath: exactStaged.stagedPath,
        expectedPngSha256: exactStaged.pngSha256,
        recoveryPromptEvidence: recoveryPromptEvidence({
          assetKey,
          claimType: 'generation',
          exactFence: exact,
          receipt
        }),
        recoveryExpectedPromptSha256: receipt.promptSha256,
        generatedImageRoot,
        sessionRoots,
        withProjectIntegrityClear: withLanePublicationEnvelope({
          withProjectIntegrityClear,
          expectedPngSha256: exactStaged.pngSha256,
          publicationEvidence: Object.freeze({ lane: 'generation' })
        }),
        verifyFenceInTransaction: async (publicationAuthority) => {
          transactionFenceToken = await verifyFenceInTransaction(exact, publicationAuthority);
        }
      });
      const actualPngSha256 = assertSettlementPngSha256(
        settlement,
        exactStaged.pngSha256
      );
      return Object.freeze({
        transactionFenceToken,
        pngSha256: actualPngSha256,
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
    claimNext: ({ execution, slot, claimFence }) => claimAndRecordImageGenerationStart({
      claim: () => worker.claimNext({
        root: execution.projectRoot,
        executionId: execution.executionId,
        batchId: execution.batchId,
        slot,
        concurrency: execution.concurrency,
        claimFence: exactLaneFence({ execution, slot, claimFence, lane })
      }),
      label: lane,
      cacheDir: () => resolveProjectScreenplayRoot(execution.projectRoot),
      lane
    }),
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
    settleCompleted: async ({
      execution,
      slot,
      claimFence,
      generatedPath,
      pngSha256,
      generatedImageRoot,
      sessionRoots,
      verifyFenceInTransaction = null,
      withProjectIntegrityClear = null
    }) => {
      const expectedPngSha256 = requirePngSha256(pngSha256);
      const settlement = await worker.settleCompleted({
        root: execution.projectRoot,
        executionId: execution.executionId,
        batchId: execution.batchId,
        slot,
        concurrency: execution.concurrency,
        claimFence: exactLaneFence({ execution, slot, claimFence, lane }),
        generatedPath,
        expectedPngSha256,
        generatedImageRoot,
        sessionRoots,
        verifyFenceInTransaction,
        withProjectIntegrityClear: withLanePublicationEnvelope({
          withProjectIntegrityClear,
          expectedPngSha256,
          publicationEvidence: Object.freeze({ lane, batchId: execution.batchId })
        })
      });
      const actualPngSha256 = assertSettlementPngSha256(
        settlement,
        expectedPngSha256
      );
      return Object.freeze({
        ...settlement,
        pngSha256: actualPngSha256,
        recoveryJournalEvidence: settlementRecoveryJournalEvidence(
          settlement,
          actualPngSha256
        ),
        publicationEvidence: Object.freeze({ lane, batchId: execution.batchId })
      });
    },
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
      assetKey,
      receipt,
      staged,
      evidenceSummary,
      generatedImageRoot,
      sessionRoots,
      verifyFenceInTransaction,
      withProjectIntegrityClear = null
    }) => {
      const exact = exactRecoveryFence({ execution, fullFence, lane });
      const exactStaged = requireRecoveryStagedEvidence(staged, receipt);
      requireRecoveryVerifiedEvidence({ evidenceSummary, receipt, staged: exactStaged });
      let transactionFenceToken = null;
      const settlement = await worker.settleCompleted({
        root: execution.projectRoot,
        executionId: execution.executionId,
        batchId: execution.batchId,
        slot: exact.slot,
        concurrency: execution.concurrency,
        claimFence: recoveryFenceV1ToClaimFenceV1(exact),
        generatedPath: receipt.savedPath,
        publicationSourcePath: exactStaged.stagedPath,
        expectedPngSha256: exactStaged.pngSha256,
        recoveryPromptEvidence: recoveryPromptEvidence({
          assetKey,
          claimType: 'revision',
          exactFence: exact,
          receipt
        }),
        recoveryExpectedPromptSha256: receipt.promptSha256,
        generatedImageRoot,
        sessionRoots,
        withProjectIntegrityClear: withLanePublicationEnvelope({
          withProjectIntegrityClear,
          expectedPngSha256: exactStaged.pngSha256,
          publicationEvidence: Object.freeze({ lane, batchId: execution.batchId })
        }),
        verifyFenceInTransaction: async (publicationAuthority) => {
          transactionFenceToken = await verifyFenceInTransaction(exact, publicationAuthority);
        }
      });
      const actualPngSha256 = assertSettlementPngSha256(
        settlement,
        exactStaged.pngSha256
      );
      return Object.freeze({
        transactionFenceToken,
        pngSha256: actualPngSha256,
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
