import {
  acquirePipelineLock,
  classifyProjectExecutionLease,
  normalizeProjectExecutionLease,
  releasePipelineLock,
  releaseProjectExecutionLease
} from '../../engine/scripts/lib/pipeline_runtime.mjs';
import { screenplayStoragePaths } from '../../engine/scripts/lib/project-storage-layout.mjs';
import { PipelineTransactionProtocolError } from '../../engine/scripts/lib/pipeline-runtime/transaction-protocol.mjs';
import { PipelineTaskRunnerError } from './pipeline-task/contracts.mjs';
import { projectExecutionBlocked } from './project-execution-blockers.mjs';

const busy = (message = '该项目已有任务或出图会话正在运行') => {
  throw new PipelineTaskRunnerError('PROJECT_TASK_BUSY', message, { status: 409 });
};

const normalizedExecution = (value, message) => {
  try {
    return normalizeProjectExecutionLease(value);
  } catch {
    busy(message);
  }
};

/**
 * Build the mutation-only admission used by external workbook registration.
 *
 * Registration must never publish an execution lease.  It first removes a
 * recoverable stale/expired lease, then owns only the operation lock while the
 * registration transaction runs.  The final release supports the narrow race
 * where a losing execution claim was published after this guard was acquired.
 */
export function createExternalAssetRegistrationAdmission({
  resolveProjectContext,
  readProjectJson,
  readGalleryActivityKinds,
  recoverTransaction,
  now = () => new Date(),
  maxLockBytes = 64 * 1024,
  maxStateBytes = 16 * 1024 * 1024
} = {}) {
  if (typeof resolveProjectContext !== 'function') {
    throw new TypeError('resolveProjectContext must be a function');
  }
  if (typeof readProjectJson !== 'function') {
    throw new TypeError('readProjectJson must be a function');
  }
  if (typeof readGalleryActivityKinds !== 'function') {
    throw new TypeError('readGalleryActivityKinds must be a function');
  }
  if (typeof recoverTransaction !== 'function') {
    throw new TypeError('recoverTransaction must be a function');
  }

  return async function withExternalAssetRegistrationAdmission(projectId, operation) {
    if (typeof operation !== 'function') throw new TypeError('operation must be a function');
    const { projectRoot, cacheDir } = await resolveProjectContext(projectId);
    const storage = screenplayStoragePaths(cacheDir);
    const blockerRequest = {
      owner: 'server-operation',
      action: 'register-external-asset-workbook',
      apiBatchOperation: null
    };
    let guard = null;
    try {
      const [screenplaySource, initialScreenplayRun] = await Promise.all([
        readProjectJson(cacheDir, storage.readingProgress, { maxBytes: maxStateBytes }),
        readProjectJson(cacheDir, storage.screenplayRunState, { maxBytes: maxStateBytes })
      ]);
      if (screenplaySource) {
        busy('内部剧本项目不能切换为外部资产表；请新建项目');
      }
      if (initialScreenplayRun) {
        busy('剧本资产 run 正在运行或暂停收尾，外部资产表未注册');
      }
      const priorValue = await readProjectJson(cacheDir, storage.executionLock, {
        maxBytes: maxLockBytes
      });
      if (priorValue) {
        const prior = normalizedExecution(
          priorValue,
          '项目执行租约无效，外部资产表未注册'
        );
        if (await classifyProjectExecutionLease(prior, { nowMs: now().getTime() }) === 'active') {
          busy();
        }
        const [mainLock, operationLock, progress, galleryKinds] = await Promise.all([
          readProjectJson(cacheDir, storage.pipelineLock, { maxBytes: maxLockBytes }),
          readProjectJson(cacheDir, storage.operationLock, { maxBytes: maxLockBytes }),
          readProjectJson(cacheDir, storage.imageProgress),
          readGalleryActivityKinds(projectRoot)
        ]);
        if (galleryKinds.size > 0) busy('项目存在图库任务，外部资产表未注册');
        if (await projectExecutionBlocked({
          mainLock,
          operationLock,
          progress,
          request: blockerRequest
        })) busy();
        try {
          await releaseProjectExecutionLease(cacheDir, {
            executionId: prior.executionId,
            owner: prior.owner,
            token: prior.token
          });
        } catch {
          busy('项目执行租约在恢复期间发生变化，请重试');
        }
      }

      try {
        await recoverTransaction(cacheDir);
      } catch (error) {
        if (error instanceof PipelineTransactionProtocolError
          && /still owned by a live process/u.test(error.message)) busy();
        throw new PipelineTaskRunnerError(
          'PROJECT_TRANSACTION_RECOVERY_FAILED',
          '项目事务恢复失败，外部资产表未注册',
          { status: 503 }
        );
      }

      try {
        guard = await acquirePipelineLock(storage.operationLock, {
          kind: 'external_asset_registration',
          key: projectId,
          leaseMode: 'transient'
        });
      } catch (error) {
        if (['PIPELINE_LOCKED', 'PIPELINE_TRANSACTION_PENDING'].includes(error?.code)) busy();
        throw error;
      }

      const [mainLock, progress, executionValue, transaction, galleryKinds, screenplayRun, currentScreenplaySource] = await Promise.all([
        readProjectJson(cacheDir, storage.pipelineLock, { maxBytes: maxLockBytes }),
        readProjectJson(cacheDir, storage.imageProgress),
        readProjectJson(cacheDir, storage.executionLock, { maxBytes: maxLockBytes }),
        readProjectJson(cacheDir, storage.transactionJournal, { maxBytes: maxStateBytes }),
        readGalleryActivityKinds(projectRoot),
        readProjectJson(cacheDir, storage.screenplayRunState, { maxBytes: maxStateBytes }),
        readProjectJson(cacheDir, storage.readingProgress, { maxBytes: maxStateBytes })
      ]);
      if (currentScreenplaySource) busy('内部剧本项目不能切换为外部资产表；请新建项目');
      if (screenplayRun) busy('剧本资产 run 正在运行或暂停收尾，外部资产表未注册');
      if (transaction) busy('项目存在未完成事务，外部资产表未注册');
      if (galleryKinds.size > 0) busy('项目存在图库任务，外部资产表未注册');
      if (executionValue) {
        const execution = normalizedExecution(
          executionValue,
          '项目执行租约无效，外部资产表未注册'
        );
        if (await classifyProjectExecutionLease(execution, { nowMs: now().getTime() }) === 'active') {
          busy();
        }
      }
      if (await projectExecutionBlocked({
        mainLock,
        operationLock: null,
        progress,
        request: blockerRequest
      })) busy();
      return await operation();
    } finally {
      if (guard) {
        await releasePipelineLock(storage.operationLock, {
          token: guard.token,
          kind: 'external_asset_registration',
          key: projectId
        }, { allowCompletedAdmissionHandoff: true });
      }
    }
  };
}
