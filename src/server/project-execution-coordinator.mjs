import {
  acquirePipelineLock,
  acquireProjectExecutionLease,
  classifyProjectExecutionLease,
  normalizeProjectExecutionLease,
  releasePipelineLock,
  releasePipelineLockIfPresent,
  releaseProjectExecutionLease,
  renewProjectExecutionLease,
  runWithProjectExecutionContext
} from '../../engine/scripts/lib/pipeline_runtime.mjs';
import { PipelineTransactionProtocolError, recoverPendingTransaction } from '../../engine/scripts/lib/pipeline-runtime/transaction-protocol.mjs';
import { PipelineTaskRunnerError } from './pipeline-task/contracts.mjs';
import {
  isDrainableScreenplayWorkbookLock,
  isResumablePipelineAction,
  projectExecutionBlocked
} from './project-execution-blockers.mjs';
import { resumableAnalysisEpisode } from './pipeline-task/runtime-resolution.mjs';
import { resolveProjectScreenplayRoot } from './project-storage/layout.mjs';
import { assertCurrentProjectLayoutV4 } from './project-storage/current-project-layout.mjs';
import { screenplayStoragePaths } from '../../engine/scripts/lib/project-storage-layout.mjs';
import { createExternalAssetRegistrationAdmission } from './external-asset-registration-admission.mjs';
import { createProjectExecutionLeaseFacade } from './project-execution-lease-facade.mjs';
import {
  API_BATCH_OPERATIONS,
  GALLERY_IMAGEGEN_LANES,
  MAX_PROJECT_LOCK_BYTES as MAX_LOCK_BYTES,
  MAX_PROJECT_STATE_BYTES as MAX_STATE_BYTES,
  projectExecutionBusy as busy,
  readDirectProjectJson as directJson,
  readGalleryActivityKinds as galleryActivityKinds,
  resolveProjectExecutionCache as cacheForProject
} from './project-execution-state-inspection.mjs';

export function createProjectExecutionCoordinator({
  resolveProjectRoot,
  now = () => new Date(),
  // The lease must outlive the supervisor turn plus the cold start of its
  // first worker.  The public supervisor still owns earlier cancellation when
  // dispatch is known to have failed.
  builtinLeaseMs = 15 * 60 * 1000,
  recoverTransaction = recoverPendingTransaction,
  resolveProjectCache = resolveProjectScreenplayRoot,
  migrateProjectLayout = assertCurrentProjectLayoutV4
} = {}) {
  if (typeof resolveProjectRoot !== 'function') throw new TypeError('resolveProjectRoot must be a function');
  if (typeof recoverTransaction !== 'function') throw new TypeError('recoverTransaction must be a function');
  if (typeof resolveProjectCache !== 'function') throw new TypeError('resolveProjectCache must be a function');
  if (typeof migrateProjectLayout !== 'function') throw new TypeError('migrateProjectLayout must be a function');
  const release = async (context) => {
    if (!context) return false;
    return releaseProjectExecutionLease(context.cacheDir, {
      executionId: context.executionId,
      owner: context.owner,
      token: context.token
    });
  };
  const renew = async (context, patch) => {
    if (!context) throw new TypeError('project execution context is required');
    const lease = await renewProjectExecutionLease(context.cacheDir, {
      executionId: context.executionId,
      owner: context.owner
    }, patch);
    return Object.freeze({
      ...context,
      token: lease.token,
      startedAt: lease.startedAt,
      phase: lease.phase,
      taskId: lease.taskId
    });
  };

  const inspectBlockers = async (projectRoot, cacheDir, request) => {
    const storage = screenplayStoragePaths(cacheDir);
    const [mainLock, operationLock, progress] = await Promise.all([
      directJson(cacheDir, storage.pipelineLock, { maxBytes: MAX_LOCK_BYTES }),
      directJson(cacheDir, storage.operationLock, { maxBytes: MAX_LOCK_BYTES }),
      directJson(cacheDir, storage.imageProgress)
    ]);
    const analysisResumeRequest = (request.owner === 'pipeline'
      && isResumablePipelineAction(request.action))
      || (request.owner === 'server-operation' && request.action === 'delete-project');
    const allowAnalysisResume = analysisResumeRequest
      && await resumableAnalysisEpisode(projectRoot) !== null;
    return projectExecutionBlocked({
      mainLock, operationLock, progress, request, allowAnalysisResume
    });
  };

  const withDrainableScreenplayWorkbookDeletion = async (
    projectId,
    operation,
    { projectRoot, cacheDir }
  ) => {
    const storage = screenplayStoragePaths(cacheDir);
    const request = {
      owner: 'server-operation',
      action: 'delete-project',
      apiBatchOperation: null
    };
    const galleryKindsBeforeGuard = await galleryActivityKinds(projectRoot);
    if (galleryKindsBeforeGuard.size > 0) {
      busy('项目存在不兼容的图库任务，当前操作已保留等待');
    }

    const existingValue = await directJson(cacheDir, storage.executionLock, {
      maxBytes: MAX_LOCK_BYTES
    });
    if (existingValue) busy();

    try {
      await recoverTransaction(cacheDir);
    } catch (error) {
      if (error instanceof PipelineTransactionProtocolError
        && /still owned by a live process/u.test(error.message)) busy();
      throw new PipelineTaskRunnerError(
        'PROJECT_TRANSACTION_RECOVERY_FAILED',
        '项目事务恢复失败，请检查项目状态后重试',
        { status: 503 }
      );
    }

    let guard = null;
    try {
      try {
        guard = await acquirePipelineLock(storage.operationLock, {
          kind: 'project_deletion',
          key: projectId,
          leaseMode: 'transient'
        });
      } catch (error) {
        if (error?.code === 'PIPELINE_LOCKED'
          || error?.code === 'PIPELINE_TRANSACTION_PENDING') busy();
        throw error;
      }

      const [mainLock, operationLock, progress, executionValue, transaction, galleryKinds] = (
        await Promise.all([
          directJson(cacheDir, storage.pipelineLock, { maxBytes: MAX_LOCK_BYTES }),
          directJson(cacheDir, storage.operationLock, { maxBytes: MAX_LOCK_BYTES }),
          directJson(cacheDir, storage.imageProgress),
          directJson(cacheDir, storage.executionLock, { maxBytes: MAX_LOCK_BYTES }),
          directJson(cacheDir, storage.transactionJournal, { maxBytes: MAX_STATE_BYTES }),
          galleryActivityKinds(projectRoot)
        ])
      );
      if (!operationLock
        || operationLock.token !== guard.token
        || operationLock.kind !== 'project_deletion'
        || operationLock.key !== projectId) {
        busy('项目删除门禁在核对期间发生变化，请重试');
      }
      if (executionValue) busy();
      if (transaction) busy('项目存在未完成事务，当前操作已保留等待');
      if (galleryKinds.size > 0) {
        busy('项目存在不兼容的图库任务，当前操作已保留等待');
      }
      if (await projectExecutionBlocked({
        mainLock,
        operationLock: null,
        progress,
        request,
        allowScreenplayWorkbookDrain: true
      })) busy();

      return await operation();
    } finally {
      if (guard) {
        await releasePipelineLockIfPresent(storage.operationLock, {
          kind: 'project_deletion', key: projectId, token: guard.token
        });
      }
    }
  };

  const claim = async ({
    projectId, owner, state, phase, label, action = null, executionId, apiBatchOperation = null
  }) => {
    const { projectRoot, cacheDir } = await cacheForProject(
      projectId,
      resolveProjectRoot,
      resolveProjectCache,
      migrateProjectLayout
    );
    const storage = screenplayStoragePaths(cacheDir);
    const blockerRequest = { owner, action, apiBatchOperation };
    const galleryKinds = await galleryActivityKinds(projectRoot);
    const galleryCompatible = galleryKinds.size === 0
      || owner === 'builtin-imagegen'
      || (owner === 'server-operation' && action === 'dispatch-gallery-imagegen');
    if (!galleryCompatible) busy('项目存在不兼容的图库任务，当前操作已保留等待');
    const existingValue = await directJson(cacheDir, storage.executionLock, {
      maxBytes: MAX_LOCK_BYTES
    });
    if (existingValue) {
      let existing;
      try { existing = normalizeProjectExecutionLease(existingValue); } catch { busy('项目执行租约无效，请先恢复项目状态'); }
      const classification = await classifyProjectExecutionLease(existing, { nowMs: now().getTime() });
      if (classification === 'active'
        || await inspectBlockers(projectRoot, cacheDir, blockerRequest)) busy();
      try {
        await releaseProjectExecutionLease(cacheDir, {
          executionId: existing.executionId, owner: existing.owner, token: existing.token
        });
      } catch { busy('项目执行租约在恢复期间发生变化，请重试'); }
    }

    try {
      await recoverTransaction(cacheDir);
    } catch (error) {
      if (error instanceof PipelineTransactionProtocolError
        && /still owned by a live process/u.test(error.message)) busy();
      throw new PipelineTaskRunnerError(
        'PROJECT_TRANSACTION_RECOVERY_FAILED',
        '项目事务恢复失败，请检查项目状态后重试',
        { status: 503 }
      );
    }
    if (await inspectBlockers(projectRoot, cacheDir, blockerRequest)) busy();

    const claimedAt = now();
    const startedAt = claimedAt.toISOString();
    let lease;
    try {
      lease = await acquireProjectExecutionLease(cacheDir, {
        executionId, owner, state, phase, label, action, startedAt,
        expiresAt: owner === 'builtin-imagegen'
          ? new Date(claimedAt.getTime() + builtinLeaseMs).toISOString()
          : null
      });
    } catch (error) {
      if (error?.code === 'PIPELINE_LOCKED' || error?.code === 'PIPELINE_TRANSACTION_PENDING') busy();
      throw error;
    }
    try {
      if (await inspectBlockers(projectRoot, cacheDir, blockerRequest)) busy();
      return Object.freeze({
        projectId, cacheDir, executionId: lease.executionId, owner: lease.owner, token: lease.token,
        startedAt: lease.startedAt, phase: lease.phase, taskId: lease.taskId
      });
    } catch (error) {
      await releaseProjectExecutionLease(cacheDir, {
        executionId: lease.executionId, owner: lease.owner, token: lease.token
      })
        .catch(() => {});
      throw error;
    }
  };

  const {
    acquirePipelineTask,
    beginBuiltinImagegen,
    renewBuiltinImagegen
  } = createProjectExecutionLeaseFacade({ claim, renew, now, builtinLeaseMs });

  const isProjectBusy = async (projectId) => {
    const { projectRoot, cacheDir } = await cacheForProject(
      projectId,
      resolveProjectRoot,
      resolveProjectCache,
      migrateProjectLayout
    );
    const storage = screenplayStoragePaths(cacheDir);
    const existingValue = await directJson(cacheDir, storage.executionLock, {
      maxBytes: MAX_LOCK_BYTES
    });
    if (existingValue) {
      let existing;
      try { existing = normalizeProjectExecutionLease(existingValue); } catch { return true; }
      if (await classifyProjectExecutionLease(existing, { nowMs: now().getTime() }) === 'active') {
        return true;
      }
    }
    return inspectBlockers(projectRoot, cacheDir, {
      owner: 'server-operation',
      action: 'inspect-project-busy',
      apiBatchOperation: null
    });
  };

  const canDispatchGalleryImagegen = async (projectId, lane) => {
    if (!GALLERY_IMAGEGEN_LANES.has(lane)) throw new TypeError('unsupported Gallery ImageGen lane');
    const { projectRoot, cacheDir } = await cacheForProject(
      projectId,
      resolveProjectRoot,
      resolveProjectCache,
      migrateProjectLayout
    );
    const storage = screenplayStoragePaths(cacheDir);
    const [existingValue, transaction] = await Promise.all([
      directJson(cacheDir, storage.executionLock, { maxBytes: MAX_LOCK_BYTES }),
      directJson(cacheDir, storage.transactionJournal, { maxBytes: MAX_STATE_BYTES })
    ]);
    if (transaction) return false;
    if (existingValue) {
      let existing;
      try { existing = normalizeProjectExecutionLease(existingValue); } catch { return false; }
      const classification = await classifyProjectExecutionLease(existing, { nowMs: now().getTime() });
      if (classification === 'active' && existing.owner !== 'builtin-imagegen') return false;
    }
    return !(await inspectBlockers(projectRoot, cacheDir, {
      owner: 'server-operation',
      action: 'dispatch-gallery-imagegen',
      apiBatchOperation: null
    }));
  };

  const withGalleryImagegenAdmission = async (projectId, lane, operation) => {
    if (!GALLERY_IMAGEGEN_LANES.has(lane)) throw new TypeError('unsupported Gallery ImageGen lane');
    if (typeof operation !== 'function') throw new TypeError('operation must be a function');
    const { cacheDir } = await cacheForProject(
      projectId,
      resolveProjectRoot,
      resolveProjectCache,
      migrateProjectLayout
    );
    const storage = screenplayStoragePaths(cacheDir);
    let guard;
    let admissionExecution = null;
    try {
      const admissionExecutionValue = await directJson(cacheDir, storage.executionLock, {
        maxBytes: MAX_LOCK_BYTES
      });
      if (admissionExecutionValue) {
        try { admissionExecution = normalizeProjectExecutionLease(admissionExecutionValue); } catch {
          busy('项目执行租约无效，图库任务已保留等待');
        }
        if (await classifyProjectExecutionLease(admissionExecution, { nowMs: now().getTime() }) === 'active'
          && admissionExecution.owner !== 'builtin-imagegen') busy();
      }
      guard = await acquirePipelineLock(storage.operationLock, {
        kind: 'gallery_imagegen_dispatch',
        key: `${projectId}:${lane}`,
        ...(admissionExecution ? { executionId: admissionExecution.executionId } : {}),
        leaseMode: 'transient'
      });
      const [mainLock, progress, executionValue, transaction] = await Promise.all([
        directJson(cacheDir, storage.pipelineLock, { maxBytes: MAX_LOCK_BYTES }),
        directJson(cacheDir, storage.imageProgress),
        directJson(cacheDir, storage.executionLock, { maxBytes: MAX_LOCK_BYTES }),
        directJson(cacheDir, storage.transactionJournal, { maxBytes: MAX_STATE_BYTES })
      ]);
      if (transaction) busy('项目存在未完成事务，图库任务已保留等待');
      if (executionValue) {
        let execution;
        try { execution = normalizeProjectExecutionLease(executionValue); } catch {
          busy('项目执行租约无效，图库任务已保留等待');
        }
        if (await classifyProjectExecutionLease(execution, { nowMs: now().getTime() }) === 'active'
          && execution.owner !== 'builtin-imagegen') busy();
        if (admissionExecution && execution.executionId !== admissionExecution.executionId) {
          busy('项目执行租约在图库登记期间发生变化，请重试');
        }
      }
      if (await projectExecutionBlocked({
        mainLock,
        operationLock: null,
        progress,
        request: {
          owner: 'server-operation',
          action: 'dispatch-gallery-imagegen',
          apiBatchOperation: null
        }
      })) busy();
      return await operation();
    } finally {
      if (guard) await releasePipelineLock(storage.operationLock, {
        token: guard.token,
        ...(admissionExecution ? { executionId: admissionExecution.executionId } : {})
      });
    }
  };
  const canDispatchGalleryDerivation = (projectId) => canDispatchGalleryImagegen(
    projectId,
    'gallery-derivation'
  );
  const withGalleryDerivationAdmission = (projectId, operation) => withGalleryImagegenAdmission(
    projectId,
    'gallery-derivation',
    operation
  );

  const withGalleryMutationAdmission = async (projectId, operation) => {
    if (typeof operation !== 'function') throw new TypeError('operation must be a function');
    const { cacheDir } = await cacheForProject(
      projectId,
      resolveProjectRoot,
      resolveProjectCache,
      migrateProjectLayout
    );
    const storage = screenplayStoragePaths(cacheDir);
    let guard;
    let admissionExecution = null;
    try {
      const admissionExecutionValue = await directJson(cacheDir, storage.executionLock, {
        maxBytes: MAX_LOCK_BYTES
      });
      if (admissionExecutionValue) {
        try { admissionExecution = normalizeProjectExecutionLease(admissionExecutionValue); } catch {
          busy('项目执行租约无效，图库变更已停止');
        }
        if (await classifyProjectExecutionLease(admissionExecution, { nowMs: now().getTime() }) === 'active'
          && admissionExecution.owner !== 'builtin-imagegen') busy();
      }
      guard = await acquirePipelineLock(storage.operationLock, {
        kind: 'gallery_mutation',
        key: projectId,
        ...(admissionExecution ? { executionId: admissionExecution.executionId } : {}),
        leaseMode: 'transient'
      });
      const [mainLock, progress, executionValue, transaction] = await Promise.all([
        directJson(cacheDir, storage.pipelineLock, { maxBytes: MAX_LOCK_BYTES }),
        directJson(cacheDir, storage.imageProgress),
        directJson(cacheDir, storage.executionLock, { maxBytes: MAX_LOCK_BYTES }),
        directJson(cacheDir, storage.transactionJournal, { maxBytes: MAX_STATE_BYTES })
      ]);
      if (transaction) busy('项目存在未完成事务，图库变更已停止');
      if (executionValue) {
        let execution;
        try { execution = normalizeProjectExecutionLease(executionValue); } catch {
          busy('项目执行租约无效，图库变更已停止');
        }
        if (await classifyProjectExecutionLease(execution, { nowMs: now().getTime() }) === 'active'
          && execution.owner !== 'builtin-imagegen') busy();
        if (admissionExecution && execution.executionId !== admissionExecution.executionId) {
          busy('项目执行租约在图库变更期间发生变化，请重试');
        }
      }
      if (await projectExecutionBlocked({
        mainLock,
        operationLock: null,
        progress,
        request: { owner: 'server-operation', action: 'mutate-gallery', apiBatchOperation: null }
      })) busy();
      return await operation();
    } finally {
      if (guard) await releasePipelineLock(storage.operationLock, {
        token: guard.token,
        ...(admissionExecution ? { executionId: admissionExecution.executionId } : {})
      });
    }
  };

  const withExternalAssetRegistrationAdmission = createExternalAssetRegistrationAdmission({
    resolveProjectContext: (projectId) => cacheForProject(
      projectId,
      resolveProjectRoot,
      resolveProjectCache,
      migrateProjectLayout
    ),
    readProjectJson: directJson, readGalleryActivityKinds: galleryActivityKinds,
    recoverTransaction,
    now,
    maxLockBytes: MAX_LOCK_BYTES,
    maxStateBytes: MAX_STATE_BYTES
  });

  const runServerOperation = async (projectId, operation, claimInput) => {
    const context = await claim({ projectId, owner: 'server-operation', state: 'running', ...claimInput });
    try { return await runWithProjectExecutionContext(context, operation); }
    finally { await release(context); }
  };

  const withProjectExecution = (projectId, operation, operationMetadata = {}) => {
    const galleryRevisionDispatch = operationMetadata?.action === 'dispatch-gallery-revision';
    return runServerOperation(projectId, operation, {
      phase: 'operation',
      label: galleryRevisionDispatch ? '登记图库返修任务' : '项目维护操作',
      action: galleryRevisionDispatch ? 'dispatch-gallery-revision' : null
    });
  };

  const withScreenplayWorkbookRepair = (projectId, operation) => {
    if (typeof operation !== 'function') throw new TypeError('operation must be a function');
    return runServerOperation(projectId, operation, {
      phase: 'operation',
      label: '修复剧本最终 Excel',
      action: 'repair-screenplay-workbook'
    });
  };

  const withProjectDeletion = async (projectId, operation) => {
    if (typeof operation !== 'function') throw new TypeError('operation must be a function');
    const projectContext = await cacheForProject(
      projectId,
      resolveProjectRoot,
      resolveProjectCache,
      migrateProjectLayout
    );
    const mainLock = await directJson(
      projectContext.cacheDir,
      screenplayStoragePaths(projectContext.cacheDir).pipelineLock,
      { maxBytes: MAX_LOCK_BYTES }
    );
    if (isDrainableScreenplayWorkbookLock(mainLock)) {
      return withDrainableScreenplayWorkbookDeletion(
        projectId,
        operation,
        projectContext
      );
    }
    return runServerOperation(projectId, operation, {
      phase: 'operation', label: '删除项目', action: 'delete-project'
    });
  };

  const withApiBatchExecution = (projectId, apiBatchOperation, operation) => {
    if (!API_BATCH_OPERATIONS.has(apiBatchOperation)) throw new TypeError('unsupported API batch operation');
    return runServerOperation(projectId, operation, {
      phase: 'generation', label: '桌面 API 批量出图',
      action: `desktop-api-batch:${apiBatchOperation}`, apiBatchOperation
    });
  };

  return Object.freeze({
    acquirePipelineTask, beginBuiltinImagegen, renewBuiltinImagegen, isProjectBusy,
    canDispatchGalleryImagegen, withGalleryImagegenAdmission, withGalleryMutationAdmission,
    canDispatchGalleryDerivation, withGalleryDerivationAdmission,
    release, renew,
    withProjectExecution, withScreenplayWorkbookRepair, withProjectDeletion, withApiBatchExecution,
    withExternalAssetRegistrationAdmission
  });
}
