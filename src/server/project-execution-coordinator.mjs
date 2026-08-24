import { lstat, readFile, realpath } from 'node:fs/promises';
import { relative, resolve } from 'node:path';

import {
  acquireProjectExecutionLease,
  classifyProjectExecutionLease,
  normalizeProjectExecutionLease,
  releaseProjectExecutionLease,
  renewProjectExecutionLease,
  runWithProjectExecutionContext
} from '../../engine/scripts/lib/pipeline_runtime.mjs';
import {
  PipelineTransactionProtocolError,
  recoverPendingTransaction
} from '../../engine/scripts/lib/pipeline-runtime/transaction-protocol.mjs';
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
import { migrateProjectStorageLayout } from './project-storage/project-layout-migration.mjs';
import { screenplayStoragePaths } from '../../engine/scripts/lib/project-storage-layout.mjs';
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

export function createProjectExecutionCoordinator({
  resolveProjectRoot,
  now = () => new Date(),
  // The lease must outlive the supervisor turn plus the cold start of its
  // first worker.  The public supervisor still owns earlier cancellation when
  // dispatch is known to have failed.
  builtinLeaseMs = 15 * 60 * 1000,
  recoverTransaction = recoverPendingTransaction,
  resolveProjectCache = resolveProjectScreenplayRoot,
  migrateProjectLayout = migrateProjectStorageLayout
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

  const runServerOperation = async (projectId, operation, claimInput) => {
    const context = await claim({ projectId, owner: 'server-operation', state: 'running', ...claimInput });
    try { return await runWithProjectExecutionContext(context, operation); }
    finally { await release(context); }
  };

  const withProjectExecution = (projectId, operation, operationMetadata = {}) => {
    const externalRegistration = operationMetadata?.action === 'register-external-asset-workbook';
    return runServerOperation(projectId, operation, {
      phase: 'operation',
      label: externalRegistration ? '注册外部资产表' : '项目维护操作',
      action: externalRegistration ? 'register-external-asset-workbook' : null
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
    acquirePipelineTask, beginBuiltinImagegen, isProjectBusy, release, renew,
    withProjectExecution, withProjectDeletion, withApiBatchExecution
  });
}
