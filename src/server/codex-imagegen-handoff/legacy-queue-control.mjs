import { basename, dirname } from 'node:path';
import { normalizeProjectExecutionLease, writeJsonAtomic } from '../../../engine/scripts/lib/pipeline_runtime.mjs';
import { resolveProjectScreenplayRoot } from '../project-storage/layout.mjs';
import { screenplayStoragePaths } from '../../../engine/scripts/lib/project-storage-layout.mjs';
import { runLegacyPauseScript, tryPausePreparedGeneration } from './pool-control.mjs';
import { resolveSoftwareScriptFile } from '../software-runtime-layout.mjs';
import { MAX_LOCK_BYTES, CodexImagegenHandoffError, fail, validateQueue, validateProgress, validateLock } from './contracts.mjs';
import { inspectDirectory, inspectDirectFile, parseJsonFile, validateProjectRoot } from './state-inspection.mjs';

export const createLegacyQueueControl = ({ resolveProjectRoot, resolveWorkerScriptsRoot, releaseBuiltinExecution, withProjectExecution }) => {
  const discardQueue = async ({ projectId } = {}) => withProjectExecution(projectId, async () => {
    const project = await validateProjectRoot(projectId, resolveProjectRoot);
    const cacheTarget = await resolveProjectScreenplayRoot(project.path);
    const cache = await inspectDirectory(dirname(cacheTarget), basename(cacheTarget));
    const storage = screenplayStoragePaths(cache.path);
    const [queueFile, progressFile] = await Promise.all([
      inspectDirectFile(cache.path, storage.imageQueue),
      inspectDirectFile(cache.path, storage.imageProgress)
    ]);
    const queue = parseJsonFile(queueFile, '出图队列');
    const queueInfo = validateQueue(queue);
    if (queueInfo.operation !== 'generate') {
      fail('QUEUE_MODE_UNSUPPORTED', '当前队列不是可取消的普通资产生成队列');
    }
    const progress = parseJsonFile(progressFile, '出图进度');
    const { counts } = validateProgress(progress, queue, queueInfo);
    if (counts.active > 0) fail('IMAGEGEN_STILL_ACTIVE', '当前仍有出图任务，不能取消队列');
    progress.queueCancellation = {
      version: 1,
      routingFingerprint: queue.routingFingerprint,
      cancelledAt: new Date().toISOString()
    };
    await writeJsonAtomic(storage.imageProgress, progress);
    return Object.freeze({ projectId, discarded: true });
  });

  // This is intentionally a queue pause, not an attempt to interrupt an
    // in-flight Codex image_gen call.  The current claim remains eligible to
    // finish; the worker simply cannot claim another item afterwards.  Explicit
    // cancellation below is the server-owned path that revokes a stuck claim.
  const pauseCurrent = async ({ projectId } = {}) => {
    const project = await validateProjectRoot(projectId, resolveProjectRoot);
    const cacheTarget = await resolveProjectScreenplayRoot(project.path);
    const cache = await inspectDirectory(dirname(cacheTarget), basename(cacheTarget));
    const storage = screenplayStoragePaths(cache.path);
    const preparedPause = await tryPausePreparedGeneration({
      projectId, cache, storage, inspectDirectFile, parseJsonFile, validateQueue, validateLock,
      maxLockBytes: MAX_LOCK_BYTES, HandoffError: CodexImagegenHandoffError, fail
    });
    if (preparedPause) return preparedPause;
    const [lockFile, executionLockFile] = await Promise.all([
      inspectDirectFile(cache.path, storage.pipelineLock, { required: false, maxBytes: MAX_LOCK_BYTES }),
      inspectDirectFile(cache.path, storage.executionLock, { required: false, maxBytes: MAX_LOCK_BYTES })
    ]);
    const lock = lockFile ? validateLock(parseJsonFile(lockFile, '流水线锁')) : null;
    if (!lock || lock.kind !== 'image_generation' || lock.leaseMode !== 'durable') {
      fail('IMAGEGEN_NOT_ACTIVE', '当前没有可暂停的内置出图项');
    }
    // A long-running image_gen call can outlive its short outer lease. The
    // durable item lock is the authoritative pause target; a stale or rotated
    // outer lease must never prevent the user from stopping that item.
    let execution = null;
    if (executionLockFile) {
      try {
        execution = normalizeProjectExecutionLease(validateLock(parseJsonFile(executionLockFile, '项目执行租约')));
      } catch (error) {
        if (error instanceof CodexImagegenHandoffError) throw error;
        fail('STATE_INVALID', '项目执行租约结构无效', { cause: error });
      }
    }
    const matchingExecution = execution?.owner === 'builtin-imagegen'
      && execution.executionId === String(lock.executionId ?? '').trim()
      ? execution
      : null;
    const scriptsRoot = await resolveWorkerScriptsRoot(project.path);
    const pauseScript = await resolveSoftwareScriptFile(scriptsRoot, ['pipeline', 'pause_current_image_job.mjs']);
    try {
      await runLegacyPauseScript({ scriptPath: pauseScript, projectRoot: project.path, key: lock.key, token: lock.token });
      if (matchingExecution) {
        const released = await releaseBuiltinExecution({
          projectId, cacheDir: cache.path, storage, execution: matchingExecution
        });
        if (released !== true) fail('IMAGEGEN_PAUSE_CONFLICT', '内置出图会话仍在变化，暂时不能暂停');
      }
    } catch (error) {
      if (error instanceof CodexImagegenHandoffError) throw error;
      fail('IMAGEGEN_PAUSE_FAILED', '内置出图未能安全暂停；当前锁和队列均已保留', { cause: error });
    }
    return Object.freeze({ projectId, paused: true });
  };

  return { discardQueue, pauseCurrent };
};
