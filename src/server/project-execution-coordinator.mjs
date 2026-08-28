import { lstat, readFile, realpath } from 'node:fs/promises';
import { relative, resolve } from 'node:path';

import {
  acquirePipelineLock,
  acquireProjectExecutionLease,
  classifyProjectExecutionLease,
  normalizeProjectExecutionLease,
  releasePipelineLock,
  releaseProjectExecutionLease,
  renewProjectExecutionLease,
  runWithProjectExecutionContext
} from '../../engine/scripts/lib/pipeline_runtime.mjs';
import { PipelineTransactionProtocolError, recoverPendingTransaction } from '../../engine/scripts/lib/pipeline-runtime/transaction-protocol.mjs';
import { PipelineTaskRunnerError, escapesRoot } from './pipeline-task/contracts.mjs';
import {
  isResumablePipelineAction,
  projectExecutionBlocked
} from './project-execution-blockers.mjs';
import {
  canonicalProjectRoot,
  resumableAnalysisEpisode,
  rootPathFromResolution
} from './pipeline-task/runtime-resolution.mjs';
import { resolveProjectScreenplayRoot } from './project-storage/layout.mjs';
import { assertCurrentProjectLayoutV4 } from './project-storage/current-project-layout.mjs';
import { screenplayStoragePaths } from '../../engine/scripts/lib/project-storage-layout.mjs';
import { getImageRevisionPaths } from '../../engine/scripts/lib/image-revision/paths.mjs';
import {
  makeEmptyImageRevisionQueue,
  validateImageRevisionQueue
} from '../../engine/scripts/lib/image-revision/queue-contracts.mjs';
import {
  makeEmptyImageRevisionProgress,
  validateImageRevisionProgress
} from '../../engine/scripts/lib/image-revision/progress-contracts.mjs';
import { validateSupervisorStore } from './gallery/revision-supervisor-state.mjs';
import { createExternalAssetRegistrationAdmission } from './external-asset-registration-admission.mjs';
const MAX_STATE_BYTES = 16 * 1024 * 1024;
const MAX_LOCK_BYTES = 64 * 1024;
const ACTION_PHASE = Object.freeze({
  'environment-check': 'split', split: 'split', 'analyze-screenplay': 'analysis',
  'build-world-overview': 'world-overview', 'complete-asset-visual-specs': 'asset-visual-specs',
  'finalize-after-confirmation': 'asset-visual-specs', 'validate-and-build-workbook': 'excel',
  'build-scoped-workbook': 'split', 'build-builtin-queue': 'excel',
  'classify-prompt-branches': 'excel', 'run-full-pipeline': 'split',
  'run-split-stage': 'split', 'run-analysis-stage': 'analysis',
  'run-world-overview-stage': 'world-overview',
  'run-asset-visual-specs-stage': 'asset-visual-specs', 'run-excel-stage': 'excel'
});
const API_BATCH_OPERATIONS = new Set(['generate', 'directory_redraw']);
const DERIVATION_OPERATIONS = new Set(['derivation', 'derivation_revision']);
const GALLERY_IMAGEGEN_LANES = new Set(['gallery-revision', 'gallery-derivation']);

const busy = (message = '该项目已有任务或出图会话正在运行') => {
  throw new PipelineTaskRunnerError('PROJECT_TASK_BUSY', message, { status: 409 });
};

const directJson = async (cacheDir, targetValue, { required = false, maxBytes = MAX_STATE_BYTES } = {}) => {
  const target = resolve(targetValue);
  const expectedRelative = relative(cacheDir, target);
  if (!expectedRelative || escapesRoot(expectedRelative)) {
    throw new PipelineTaskRunnerError('PROJECT_STATE_UNSAFE', '项目执行状态文件越出 Cache', { status: 409 });
  }
  let info;
  try {
    info = await lstat(target);
  } catch (error) {
    if (!required && error?.code === 'ENOENT') return null;
    throw new PipelineTaskRunnerError('PROJECT_STATE_UNAVAILABLE', '项目执行状态不可读取', { status: 503 });
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > maxBytes) {
    throw new PipelineTaskRunnerError('PROJECT_STATE_UNSAFE', '项目执行状态文件不安全', { status: 409 });
  }
  const canonical = await realpath(target);
  if (escapesRoot(relative(cacheDir, canonical)) || relative(cacheDir, canonical) !== expectedRelative) {
    throw new PipelineTaskRunnerError('PROJECT_STATE_UNSAFE', '项目执行状态文件越出 Cache', { status: 409 });
  }
  try {
    return JSON.parse(await readFile(canonical, 'utf8'));
  } catch {
    throw new PipelineTaskRunnerError('PROJECT_STATE_INVALID', '项目执行状态不是有效 JSON', { status: 409 });
  }
};

const cacheForProject = async (
  projectId, resolveProjectRoot, resolveProjectCache, migrateProjectLayout
) => {
  const projectRoot = await canonicalProjectRoot(rootPathFromResolution(await resolveProjectRoot(projectId)));
  const resolveContainedCache = async () => {
    const cacheDir = await realpath(await resolveProjectCache(projectRoot, { create: true }));
    if (escapesRoot(relative(projectRoot, cacheDir)) || relative(projectRoot, cacheDir) === '') {
      throw new PipelineTaskRunnerError(
        'PROJECT_STATE_UNSAFE',
        '项目缓存目录越出项目根目录',
        { status: 409 }
      );
    }
    return cacheDir;
  };
  await resolveContainedCache();
  await migrateProjectLayout(projectRoot);
  const cacheDir = await resolveContainedCache();
  return { projectRoot, cacheDir };
};

const optionalProjectJson = async (projectRoot, target, label, maxBytes = MAX_STATE_BYTES) => {
  const containment = relative(projectRoot, target);
  if (!containment || escapesRoot(containment)) {
    throw new PipelineTaskRunnerError('PROJECT_STATE_UNSAFE', `${label}越出项目根`, { status: 409 });
  }
  let info;
  try { info = await lstat(target); } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > maxBytes) {
    throw new PipelineTaskRunnerError('PROJECT_STATE_UNSAFE', `${label}不是安全 JSON 文件`, { status: 409 });
  }
  const canonical = await realpath(target);
  if (escapesRoot(relative(projectRoot, canonical))) {
    throw new PipelineTaskRunnerError('PROJECT_STATE_UNSAFE', `${label}越出项目根`, { status: 409 });
  }
  try { return JSON.parse(await readFile(canonical, 'utf8')); } catch {
    throw new PipelineTaskRunnerError('PROJECT_STATE_INVALID', `${label}不是有效 JSON`, { status: 409 });
  }
};

const galleryActivityKinds = async (projectRoot) => {
  const paths = getImageRevisionPaths(projectRoot);
  const supervisorPath = resolve(paths.revisionCacheDir, 'supervisor.json');
  const [rawQueue, rawProgress, rawSupervisor] = await Promise.all([
    optionalProjectJson(projectRoot, paths.queuePath, '图库队列'),
    optionalProjectJson(projectRoot, paths.progressPath, '图库进度'),
    optionalProjectJson(projectRoot, supervisorPath, '图库调度状态')
  ]);
  if (!rawQueue && !rawProgress && !rawSupervisor) return new Set();
  const queue = validateImageRevisionQueue(rawQueue ?? makeEmptyImageRevisionQueue());
  const progress = validateImageRevisionProgress(rawProgress ?? makeEmptyImageRevisionProgress());
  const supervisor = rawSupervisor ? validateSupervisorStore(rawSupervisor) : null;
  const activeBatchIds = new Set(Object.values(progress.items)
    .filter((state) => ['claim_pending', 'generating'].includes(state?.status))
    .map((state) => state.batchId));
  for (const [batchId, record] of Object.entries(supervisor?.batches ?? {})) {
    if (['dispatched', 'active'].includes(record.status)
      || ['pending', 'recovering', 'retry_wait', 'blocked'].includes(record.recovery?.state)) {
      activeBatchIds.add(batchId);
    }
  }
  const result = new Set();
  for (const batchId of activeBatchIds) {
    const items = queue.items.filter((item) => item.batchId === batchId);
    if (!items.length) throw new PipelineTaskRunnerError(
      'PROJECT_STATE_INVALID', '图库活动批次不属于当前队列', { status: 409 }
    );
    const derivation = items.every((item) => DERIVATION_OPERATIONS.has(item.operation));
    const revision = items.every((item) => !DERIVATION_OPERATIONS.has(item.operation));
    if (!derivation && !revision) throw new PipelineTaskRunnerError(
      'PROJECT_STATE_INVALID', '图库活动批次混用了返修与衍生任务', { status: 409 }
    );
    result.add(derivation ? 'derivation' : 'revision');
  }
  return result;
};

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

  const acquirePipelineTask = ({ projectId, action }) => claim({
    projectId,
    owner: 'pipeline',
    state: 'queued',
    phase: ACTION_PHASE[action] ?? 'operation',
    label: '本地流水线任务',
    action
  });

  const beginBuiltinImagegen = ({ projectId, executionId }) => claim({
    projectId,
    executionId,
    owner: 'builtin-imagegen',
    state: 'prepared',
    phase: 'generation',
    label: '等待内置 ImageGen 接管'
  });

  const renewBuiltinImagegen = async (context) => {
    if (!context || context.owner !== 'builtin-imagegen') {
      throw new TypeError('builtin ImageGen execution context is required');
    }
    const renewedAt = now();
    if (!(renewedAt instanceof Date) || !Number.isFinite(renewedAt.getTime())) {
      throw new TypeError('now must return a valid Date');
    }
    return renew(context, {
      state: 'running',
      phase: 'generation',
      label: '内置 ImageGen 批量出图',
      expiresAt: new Date(renewedAt.getTime() + builtinLeaseMs).toISOString()
    });
  };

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

  const withProjectDeletion = (projectId, operation) => runServerOperation(projectId, operation, {
    phase: 'operation', label: '删除项目', action: 'delete-project'
  });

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
    withProjectExecution, withProjectDeletion, withApiBatchExecution,
    withExternalAssetRegistrationAdmission
  });
}
