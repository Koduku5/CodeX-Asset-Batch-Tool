import { spawn } from 'node:child_process';

import {
  acquirePipelineLock,
  normalizeProjectExecutionLease,
  releasePipelineLock,
  writeJsonAtomic
} from '../../../engine/scripts/lib/pipeline_runtime.mjs';
import {
  imagegenPoolStatePath,
  normalizeImagegenPoolState
} from '../../../engine/scripts/lib/imagegen-pool-state.mjs';
import {
  assertNoPublishedGenerationOutput,
  recoverCommittingPooledGenerationClaims
} from '../../../engine/scripts/lib/image-job/pooled-finalization.mjs';

export const preparedGenerationPoolPath = (storage) => imagegenPoolStatePath(storage.builtinGeneration);

export const preparedGenerationConcurrency = ({
  queue,
  poolStateFile,
  parseJsonFile,
  HandoffError,
  fail
}) => {
  const configured = Number.isInteger(queue.builtinPromptBatch?.builtinConcurrency)
    ? queue.builtinPromptBatch.builtinConcurrency
    : 3;
  try {
    const effective = normalizeImagegenPoolState(
      poolStateFile ? parseJsonFile(poolStateFile, 'ImageGen 池有效并发状态') : null,
      configured
    ).effectiveConcurrency;
    return { configured, effective };
  } catch (error) {
    if (error instanceof HandoffError) throw error;
    fail('STATE_INVALID', 'ImageGen 池有效并发状态无效', { cause: error });
  }
};

export const verifyPreparedGenerationPoolSnapshot = async ({
  cache,
  poolStatePath,
  poolStateFile,
  inspectDirectFile,
  verifyDirectFileSnapshot,
  maxBytes,
  fail
}) => {
  const late = await inspectDirectFile(cache.path, poolStatePath, {
    required: false,
    maxBytes,
    read: false
  });
  if (!poolStateFile && late) {
    fail('STATE_CHANGED_DURING_READ', '项目状态在检查期间发生变化，请重试', { status: 409 });
  }
  if (poolStateFile) {
    await verifyDirectFileSnapshot(cache.path, poolStatePath, poolStateFile, { maxBytes });
  }
};

export const tryPausePreparedGeneration = async ({
  projectId,
  cache,
  storage,
  inspectDirectFile,
  parseJsonFile,
  validateQueue,
  validateLock,
  maxLockBytes,
  HandoffError,
  fail
}) => {
  const [queueFile, progressFile, executionFile] = await Promise.all([
    inspectDirectFile(cache.path, storage.imageQueue, { required: false }),
    inspectDirectFile(cache.path, storage.imageProgress, { required: false }),
    inspectDirectFile(cache.path, storage.executionLock, { required: false, maxBytes: maxLockBytes })
  ]);
  if (!queueFile || !progressFile || validateQueue(parseJsonFile(queueFile, '出图队列')).version !== 5) {
    return null;
  }
  const execution = executionFile
    ? normalizeProjectExecutionLease(validateLock(parseJsonFile(executionFile, '项目执行租约')))
    : null;
  let guard;
  try {
    guard = await acquirePipelineLock(storage.operationLock, {
      kind: 'image_generation_pause',
      key: 'generation',
      ...(execution ? { executionId: execution.executionId } : {}),
      leaseMode: 'transient'
    });
    const progress = parseJsonFile(
      await inspectDirectFile(cache.path, storage.imageProgress),
      '出图进度'
    );
    if (!progress?.items || typeof progress.items !== 'object' || Array.isArray(progress.items)) {
      fail('STATE_INVALID', '出图进度结构无效');
    }
    progress.paused = true;
    progress.pausedAt = new Date().toISOString();
    await writeJsonAtomic(storage.imageProgress, progress);
  } catch (error) {
    if (error instanceof HandoffError) throw error;
    fail('IMAGEGEN_PAUSE_FAILED', '内置出图未能安全暂停；正在执行的项目会继续保留', { cause: error });
  } finally {
    if (guard) await releasePipelineLock(storage.operationLock, {
      token: guard.token,
      ...(execution ? { executionId: execution.executionId } : {})
    });
  }
  return Object.freeze({ projectId, paused: true });
};

export const resumePreparedGeneration = async ({
  projectId,
  cache,
  storage,
  inspectDirectFile,
  parseJsonFile,
  validateQueue,
  validateProgress,
  validateLock,
  maxLockBytes,
  HandoffError,
  fail,
  releaseExecution
}) => {
  const [queueFile, progressFile, executionFile] = await Promise.all([
    inspectDirectFile(cache.path, storage.imageQueue, { required: false }),
    inspectDirectFile(cache.path, storage.imageProgress, { required: false }),
    inspectDirectFile(cache.path, storage.executionLock, { required: false, maxBytes: maxLockBytes })
  ]);
  if (!queueFile || !progressFile || validateQueue(parseJsonFile(queueFile, '出图队列')).version !== 5) {
    return null;
  }
  const execution = executionFile
    ? normalizeProjectExecutionLease(validateLock(parseJsonFile(executionFile, '项目执行租约')))
    : null;
  if (execution && execution.owner !== 'builtin-imagegen') {
    fail('IMAGEGEN_RESUME_CONFLICT', '项目已由其他任务接管，不能继续内置出图');
  }

  let guard;
  try {
    guard = await acquirePipelineLock(storage.operationLock, {
      kind: 'image_generation_resume',
      key: 'generation',
      ...(execution ? { executionId: execution.executionId } : {}),
      leaseMode: 'transient'
    });
    const queue = parseJsonFile(await inspectDirectFile(cache.path, storage.imageQueue), '出图队列');
    const queueInfo = validateQueue(queue);
    const progress = parseJsonFile(await inspectDirectFile(cache.path, storage.imageProgress), '出图进度');
    const { counts } = validateProgress(progress, queue, queueInfo);
    if (progress.paused !== true) return null;
    if (counts.active > 0) {
      fail('IMAGEGEN_STILL_ACTIVE', '暂停前已领取的出图项仍在收尾，请稍后继续');
    }
    if (execution) {
      const released = await releaseExecution(execution);
      if (released !== true) {
        fail('IMAGEGEN_RESUME_CONFLICT', '旧出图会话仍在变化，暂时不能继续');
      }
    }
    delete progress.paused;
    delete progress.pausedAt;
    await writeJsonAtomic(storage.imageProgress, progress);
    return Object.freeze({ projectId, resumed: true });
  } catch (error) {
    if (error instanceof HandoffError) throw error;
    fail('IMAGEGEN_RESUME_FAILED', '人工暂停状态未能安全解除', { cause: error });
  } finally {
    if (guard) await releasePipelineLock(storage.operationLock, {
      token: guard.token,
      ...(execution ? { executionId: execution.executionId } : {})
    });
  }
};

// A worker can die while image_gen is running and therefore never reach its
// settlement port. This legacy operation may revoke only claims for which no
// image is observable. Any generated/staged result remains bound to its claim
// and execution until the shared RecoveryPort can apply the complete fence.
export const forceCancelPreparedGeneration = async ({
  projectId,
  projectRoot,
  cache,
  storage,
  inspectDirectFile,
  parseJsonFile,
  validateQueue,
  validateProgress,
  validateLock,
  maxLockBytes,
  HandoffError,
  fail,
  releaseExecution,
  recoveryOnly = false,
  expireTransient = false,
  abandonBlocked = false,
  preserveRetryable = false
}) => {
  const [queueFile, progressFile, executionFile] = await Promise.all([
    inspectDirectFile(cache.path, storage.imageQueue, { required: false }),
    inspectDirectFile(cache.path, storage.imageProgress, { required: false }),
    inspectDirectFile(cache.path, storage.executionLock, { required: false, maxBytes: maxLockBytes })
  ]);
  if (!queueFile || !progressFile || validateQueue(parseJsonFile(queueFile, '出图队列')).version !== 5) {
    return null;
  }
  const initialExecution = executionFile
    ? normalizeProjectExecutionLease(validateLock(parseJsonFile(executionFile, '项目执行租约')))
    : null;
  if (initialExecution && initialExecution.owner !== 'builtin-imagegen') {
    fail('IMAGEGEN_CANCEL_CONFLICT', '项目已由其他任务接管，未取消队列');
  }

  let guard;
  try {
    guard = await acquirePipelineLock(storage.operationLock, {
      kind: 'image_generation_cancel',
      key: 'generation',
      ...(initialExecution ? { executionId: initialExecution.executionId } : {}),
      leaseMode: 'transient'
    });
    const queue = parseJsonFile(await inspectDirectFile(cache.path, storage.imageQueue), '出图队列');
    const queueInfo = validateQueue(queue);
    if (queueInfo.version !== 5) return null;
    const progress = parseJsonFile(await inspectDirectFile(cache.path, storage.imageProgress), '出图进度');
    validateProgress(progress, queue, queueInfo);
    const scopedKeys = queueInfo.scopedKeys;
    const activeEntries = Object.entries(progress.items).filter(([key, state]) => (
      scopedKeys.has(key)
      && state?.status === 'generating'
      && state.backend === 'builtin'
    ));
    if (activeEntries.length === 0 && progress.paused !== true && !initialExecution) return null;
    const recovered = await recoverCommittingPooledGenerationClaims({
      root: projectRoot,
      cacheDir: cache.path,
      queue,
      progress,
      activeEntries
    });
    if (recovered.publicationRequired.size > 0) {
      const first = recovered.publicationRequired.values().next().value;
      if (recoveryOnly) {
        return Object.freeze({
          projectId,
          recoveryPending: true,
          publicationRequired: recovered.publicationRequired.size,
          detected: activeEntries.length,
          recovered: recovered.completed.size,
          pending: recovered.publicationRequired.size,
          retryQueuedDuringRecovery: 0,
          ...(initialExecution ? { executionId: initialExecution.executionId } : {}),
          message: String(first?.message
            ?? '已生成图片必须由共享 RecoveryPort 完成正式落库')
        });
      }
      fail(
        'IMAGEGEN_RECOVERY_PORT_REQUIRED',
        '已生成图片必须由共享 RecoveryPort 完成正式落库；原 claim 与 execution 已保留',
        { cause: first }
      );
    }
    if (recovered.blocked.size > 0 && !abandonBlocked) {
      const first = recovered.blocked.values().next().value;
      if (recoveryOnly) {
        return Object.freeze({
          projectId,
          recoveryBlocked: true,
          detected: activeEntries.length,
          recovered: recovered.completed.size,
          blocked: recovered.blocked.size,
          ...(initialExecution ? { executionId: initialExecution.executionId } : {}),
          message: String(first?.message ?? '未落库图片与当前 claim 冲突')
        });
      }
      fail('IMAGEGEN_RECOVERY_BLOCKED', '未落库图片与当前 claim 或正式输出冲突，未撤销领取项', {
        cause: first
      });
    }
    if (abandonBlocked) {
      for (const key of recovered.blocked.keys()) {
        const item = queue.items.find((candidate) => candidate.key === key);
        if (!item) fail('STATE_INVALID', '待放弃的未落库 claim 不属于当前队列');
        try {
          await assertNoPublishedGenerationOutput({
            root: projectRoot,
            opened: recovered.opened,
            item
          });
        } catch (error) {
          fail(
            'IMAGEGEN_ABANDON_OUTPUT_CONFLICT',
            '正式输出位置已经存在图片；为避免覆盖，不能放弃该结果并自动重新生成',
            { cause: error }
          );
        }
      }
    }
    if (recovered.transient.size > 0 && !expireTransient) {
      if (recoveryOnly) {
        return Object.freeze({
          projectId,
          recoveryPending: true,
          detected: activeEntries.length,
          recovered: recovered.completed.size,
          pending: recovered.transient.size,
          ...(initialExecution ? { executionId: initialExecution.executionId } : {})
        });
      }
      fail('IMAGEGEN_RECOVERY_PENDING', '已生成图片的会话证据仍在写入，请稍后再取消', {
        cause: recovered.transient.values().next().value
      });
    }
    if (recoveryOnly && preserveRetryable && recovered.retryable.size > 0) {
      return Object.freeze({
        projectId,
        recoveryPending: true,
        detected: activeEntries.length,
        recovered: recovered.completed.size,
        pending: recovered.transient.size + recovered.retryable.size,
        ...(initialExecution ? { executionId: initialExecution.executionId } : {})
      });
    }
    const revocableEntries = activeEntries.filter(([key]) => (
      recovered.retryable.has(key)
      || (expireTransient && recovered.transient.has(key))
      || (abandonBlocked && recovered.blocked.has(key))
    ));

    // Make every current claim fail closed before touching the execution lease.
    // The attempt ledger is retained because the ImageGen request may already
    // have reached the provider even if the desktop worker has disappeared.
    for (const [key, state] of revocableEntries) {
      progress.items[key] = state?.attemptLedger === undefined
        ? {}
        : { attemptLedger: state.attemptLedger };
    }
    progress.paused = true;
    progress.pausedAt = new Date().toISOString();
    await writeJsonAtomic(storage.imageProgress, progress);

    if (initialExecution) {
      const released = await releaseExecution(initialExecution);
      if (released !== true) {
        fail('IMAGEGEN_CANCEL_CONFLICT', '旧出图会话仍在变化；已安全阻止其继续领取，请重试取消以释放会话');
      }
    }

    // Only clear the pause gate after the former execution lease is gone.  The
    // next handoff obtains a fresh execution id but the dispatcher retains the
    // same persistent business-type/slot task identity.
    delete progress.paused;
    delete progress.pausedAt;
    await writeJsonAtomic(storage.imageProgress, progress);
    return Object.freeze({
      projectId,
      cancelled: true,
      ...(recoveryOnly ? {
        executionIsolated: Boolean(initialExecution),
        ...(initialExecution ? { executionId: initialExecution.executionId } : {}),
        detectedDuringRecovery: activeEntries.length,
        retryQueuedDuringRecovery: revocableEntries.length
      } : {}),
      ...(recoveryOnly && recovered.completed.size > 0
        ? { completedDuringRecovery: recovered.completed.size }
        : {})
    });
  } catch (error) {
    if (error instanceof HandoffError) throw error;
    fail('IMAGEGEN_CANCEL_FAILED', '未能安全回收卡住的内置出图会话；队列已保持暂停或原状', { cause: error });
  } finally {
    if (guard) await releasePipelineLock(storage.operationLock, {
      token: guard.token,
      ...(initialExecution ? { executionId: initialExecution.executionId } : {})
    });
  }
};

export const runLegacyPauseScript = ({ scriptPath, projectRoot, key, token }) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [scriptPath, projectRoot, key, token], {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-2_048); });
  child.once('error', reject);
  child.once('close', (code) => {
    if (code === 0) resolve();
    else reject(new Error(stderr || `pause script exited with ${code}`));
  });
});
