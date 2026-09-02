import { createHash } from 'node:crypto';
import { basename, dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  classifyProjectExecutionLease,
  normalizeProjectExecutionLease,
  writeJsonAtomic
} from '../../engine/scripts/lib/pipeline_runtime.mjs';
import { isBuiltinTransitionMarker } from '../../engine/scripts/lib/image-job/claim-contracts.mjs';
import { resolveProjectScreenplayRoot } from './project-storage/layout.mjs';
import { screenplayStoragePaths } from '../../engine/scripts/lib/project-storage-layout.mjs';
import { externalAssetRegistrationBinding } from '../../engine/scripts/lib/image_queue_asset_source.mjs';
import { forceCancelPreparedGeneration, preparedGenerationConcurrency, preparedGenerationPoolPath, runLegacyPauseScript, tryPausePreparedGeneration, verifyPreparedGenerationPoolSnapshot } from './codex-imagegen-handoff/pool-control.mjs';
import { createImagegenRecoveryOperations } from './codex-imagegen-handoff/recovery-operations.mjs';
import { createNativeImagegenDispatchOperations } from './codex-imagegen-handoff/native-dispatch.mjs';
import { DEFAULT_SOFTWARE_SKILLS_ROOT } from './software-skill-layout.mjs';
import {
  DEFAULT_SOFTWARE_SCRIPTS_ROOT,
  resolveSoftwareScriptFile
} from './software-runtime-layout.mjs';
import { createCodexImagegenHandoffSetup } from './codex-imagegen-handoff/service-setup.mjs';
import {
  MAX_LOCK_BYTES,
  MAX_STATE_BYTES,
  CodexImagegenHandoffError,
  activeBackendFrom,
  activeReason,
  batchMatchesPreset,
  emptyCounts,
  fail,
  generationBatchStatus,
  isObject,
  publicSummary,
  validateBatchShape,
  validateLock,
  validatePresetShape,
  validateProgress,
  validateQueue,
  validPendingExternalAssetRegistration
} from './codex-imagegen-handoff/contracts.mjs';
import {
  inspectDirectFile,
  inspectDirectory,
  parseJsonFile,
  validateProjectRoot,
  verifyDirectFileSnapshot,
  verifyDirectoryIdentity
} from './codex-imagegen-handoff/state-inspection.mjs';

export {
  CODEX_IMAGEGEN_HANDOFF_SUMMARY_VERSION,
  CodexImagegenHandoffError
} from './codex-imagegen-handoff/contracts.mjs';

export function createCodexImagegenHandoffService({
  resolveProjectRoot,
  beginProjectExecution,
  releaseProjectExecution = async () => false,
  withProjectExecution = async (_projectId, operation) => operation(),
  softwareScriptsRoot = DEFAULT_SOFTWARE_SCRIPTS_ROOT,
  softwareSkillsRoot = DEFAULT_SOFTWARE_SKILLS_ROOT,
  prepareOrchestratorWorkspace = null
} = {}) {
  if (typeof resolveProjectRoot !== 'function') throw new TypeError('resolveProjectRoot must be a function');
  if (typeof beginProjectExecution !== 'function') throw new TypeError('beginProjectExecution must be a function');
  if (typeof releaseProjectExecution !== 'function') throw new TypeError('releaseProjectExecution must be a function');
  if (typeof withProjectExecution !== 'function') throw new TypeError('withProjectExecution must be a function');

  if (prepareOrchestratorWorkspace !== null && typeof prepareOrchestratorWorkspace !== 'function') {
    throw new TypeError('prepareOrchestratorWorkspace must be a function');
  }
  const {
    releaseBuiltinExecution,
    resolveOrchestratorWorkingDirectory,
    resolveWorkerScriptsRoot
  } = createCodexImagegenHandoffSetup({
    releaseProjectExecution,
    softwareScriptsRoot,
    softwareSkillsRoot,
    prepareOrchestratorWorkspace
  });

  const activeExecutionLock = async (file) => {
    if (!file) return null;
    let lease;
    try {
      lease = normalizeProjectExecutionLease(validateLock(parseJsonFile(file, '项目执行租约')));
    } catch (error) {
      if (error instanceof CodexImagegenHandoffError) throw error;
      fail('STATE_INVALID', '项目执行租约结构无效', { cause: error });
    }
    return await classifyProjectExecutionLease(lease) === 'active' ? lease : null;
  };

  const inspect = async ({ projectId } = {}) => {
    const project = await validateProjectRoot(projectId, resolveProjectRoot);
    const cacheTarget = await resolveProjectScreenplayRoot(project.path);
    const cache = await inspectDirectory(
      dirname(cacheTarget),
      basename(cacheTarget),
      { required: false }
    );
    if (!cache) {
      return {
        project,
        summary: publicSummary({ projectId, status: 'blocked', reasonCode: 'QUEUE_NOT_BUILT' })
      };
    }
    const storage = screenplayStoragePaths(cache.path);

    const poolStatePath = preparedGenerationPoolPath(storage);
    const [queueFile, presetFile, progressFile, poolStateFile, lockFile, operationLockFile, executionLockFile, transactionFile, formalAssetsFile, externalRegistrationFile] = await Promise.all([
      inspectDirectFile(cache.path, storage.imageQueue, { required: false }),
      inspectDirectFile(cache.path, storage.builtinPromptPreset, { required: false }),
      inspectDirectFile(cache.path, storage.imageProgress, { required: false }),
      inspectDirectFile(cache.path, poolStatePath, { required: false, maxBytes: MAX_LOCK_BYTES }),
      inspectDirectFile(cache.path, storage.pipelineLock, { required: false, maxBytes: MAX_LOCK_BYTES }),
      inspectDirectFile(cache.path, storage.operationLock, { required: false, maxBytes: MAX_LOCK_BYTES }),
      inspectDirectFile(cache.path, storage.executionLock, { required: false, maxBytes: MAX_LOCK_BYTES }),
      inspectDirectFile(cache.path, storage.transactionJournal, { required: false, maxBytes: MAX_STATE_BYTES, read: false }),
      inspectDirectFile(cache.path, storage.formalAssets, { required: false }),
      inspectDirectFile(cache.path, storage.externalAssetRegistration, { required: false })
    ]);

    const mainLock = lockFile ? validateLock(parseJsonFile(lockFile, '流水线锁')) : null;
    const operationLock = operationLockFile
      ? validateLock(parseJsonFile(operationLockFile, '流水线操作锁'))
      : null;
    const executionLock = await activeExecutionLock(executionLockFile);
    const locks = [mainLock, operationLock, executionLock].filter(Boolean);

    if (!queueFile) {
      const backend = locks.length ? activeBackendFrom(new Set(), locks) : null;
      const summary = publicSummary({
        projectId,
        status: locks.length ? 'active' : 'blocked',
        reasonCode: locks.length ? activeReason(backend) : 'QUEUE_NOT_BUILT',
        activeBackend: backend
      });
      return { project, summary };
    }

    const queue = parseJsonFile(queueFile, '出图队列');
    if (validPendingExternalAssetRegistration(queue)) {
      const backend = locks.length ? activeBackendFrom(new Set(), locks) : null;
      return {
        project,
        summary: publicSummary({
          projectId,
          status: transactionFile ? 'blocked' : locks.length ? 'active' : 'blocked',
          reasonCode: transactionFile
            ? 'RECOVERY_REQUIRED'
            : locks.length ? activeReason(backend) : 'PRESET_NOT_CONFIGURED',
          activeBackend: backend
        })
      };
    }
    const queueInfo = validateQueue(queue);
    const formalEligibility = /^formal:([a-f0-9]{64})$/u.exec(queue.eligibilityFingerprint);
    if (formalEligibility && (!formalAssetsFile || createHash('sha256')
      .update(formalAssetsFile.contents, 'utf8')
      .digest('hex') !== formalEligibility[1])) {
      return {
        project,
        summary: publicSummary({
          projectId,
          status: 'blocked',
          reasonCode: 'QUEUE_PREPARATION_REQUIRED'
        })
      };
    }
    let currentRegistration = null;
    if (externalRegistrationFile) {
      try {
        currentRegistration = externalAssetRegistrationBinding(
          parseJsonFile(externalRegistrationFile, '外部资产注册')
        );
      } catch (error) {
        if (error instanceof CodexImagegenHandoffError) throw error;
        fail('STATE_INVALID', '外部资产注册结构无效', { cause: error });
      }
    }
    if (queueInfo.usesCurrentFormalAssets
      && !isDeepStrictEqual(queueInfo.assetRegistration, currentRegistration)) {
      return {
        project,
        summary: publicSummary({
          projectId,
          status: 'blocked',
          reasonCode: 'QUEUE_PREPARATION_REQUIRED'
        })
      };
    }
    for (const lock of locks) validateLock(lock, queueInfo);

    let counts = emptyCounts();
    counts.total = queueInfo.scopedKeys.size;
    let queueCounts = counts;
    let progress = null;
    let progressInfo = null;
    if (progressFile) {
      progress = parseJsonFile(progressFile, '出图进度');
      progressInfo = validateProgress(progress, queue, queueInfo);
      counts = progressInfo.counts;
      queueCounts = counts;
    }

    const concurrency = preparedGenerationConcurrency({
      queue, poolStateFile, parseJsonFile, HandoffError: CodexImagegenHandoffError, fail
    });
    const base = {
      projectId,
      queueEstablished: true,
      counts,
      activeBackend: null,
      enabledSheets: [...queueInfo.enabledSheets],
      concurrency
    };

    if (transactionFile) {
      return { project, summary: publicSummary({ ...base, status: 'blocked', reasonCode: 'RECOVERY_REQUIRED' }) };
    }
    if (queueInfo.operation !== 'generate') {
      return { project, summary: publicSummary({ ...base, status: 'blocked', reasonCode: 'QUEUE_MODE_UNSUPPORTED' }) };
    }
    if (queue.items.length === 0) {
      return { project, summary: publicSummary({ ...base, status: 'blocked', reasonCode: 'QUEUE_EMPTY' }) };
    }
    if (progress?.queueCancellation) {
      return { project, summary: publicSummary({ ...base, status: 'cancelled', reasonCode: 'QUEUE_CANCELLED' }) };
    }
    if (!presetFile) {
      return { project, summary: publicSummary({ ...base, status: 'blocked', reasonCode: 'PRESET_NOT_CONFIGURED' }) };
    }
    const preset = validatePresetShape(parseJsonFile(presetFile, '内置提示词预设'));
    if (!queue.builtinPromptBatch) {
      return { project, summary: publicSummary({ ...base, status: 'blocked', reasonCode: 'BATCH_NOT_ATTACHED' }) };
    }
    const batch = validateBatchShape(queue.builtinPromptBatch);
    const presetMatches = batchMatchesPreset(batch, preset);
    if (!presetMatches) {
      return { project, summary: publicSummary({ ...base, status: 'blocked', reasonCode: 'BATCH_OUT_OF_SYNC' }) };
    }
    base.presetConfigured = true;
    if (queueInfo.version !== 5) {
      return { project, summary: publicSummary({ ...base, status: 'blocked', reasonCode: 'QUEUE_PREPARATION_REQUIRED' }) };
    }
    if (!progressFile || !progress || !progressInfo) {
      return { project, summary: publicSummary({ ...base, status: 'blocked', reasonCode: 'PROGRESS_NOT_READY' }) };
    }
    const batchStatus = generationBatchStatus(batch, progress, queue, queueInfo, queueCounts);
    base.quota = batchStatus.quota;
    base.counts = batchStatus.counts;
    if (queueCounts.selected === 0) {
      return { project, summary: publicSummary({ ...base, status: 'blocked', reasonCode: 'NO_SELECTED_ITEMS' }) };
    }
    // Validate the immutable queue snapshot against the current preset before
    // reporting a manual pause. This lets a newly saved configuration replace
    // a paused old queue instead of accidentally resuming it.
    if (progress?.paused === true) {
      return {
        project,
        summary: publicSummary({
          ...base,
          status: 'blocked',
          reasonCode: 'USER_PAUSED',
          ...(progressInfo?.activeBackends?.size
            ? { activeBackend: activeBackendFrom(progressInfo.activeBackends, locks) }
            : {})
        })
      };
    }

    const activeBackends = progressInfo.activeBackends;
    const handoffPending = executionLock?.owner === 'builtin-imagegen'
      && ['prepared', 'running'].includes(executionLock.state)
      && locks.length === 1
      && activeBackends.size === 0;
    if (handoffPending) {
      return {
        project,
        summary: publicSummary({
          ...base,
          status: 'blocked',
          reasonCode: 'HANDOFF_PENDING',
          activeBackend: 'builtin'
        })
      };
    }
    // A durable execution lease may expire or a desktop task may disappear
    // without delivering fail-and-next.  Do not pretend that such a claim is
    // still making progress: surface a distinct recoverable state so polling
    // clients can offer the server-owned cancel/re-dispatch action.
    if (activeBackends.size && locks.length === 0) {
      const backend = activeBackendFrom(activeBackends, []);
      return {
        project,
        summary: publicSummary({
          ...base,
          status: 'blocked',
          reasonCode: 'ACTIVE_STATE_UNOWNED',
          activeBackend: backend
        })
      };
    }
    if (locks.length || activeBackends.size) {
      const backend = activeBackendFrom(activeBackends, locks);
      return {
        project,
        summary: publicSummary({
          ...base,
          status: 'active',
          reasonCode: activeReason(backend),
          activeBackend: backend
        })
      };
    }

    const [lateLock, lateOperationLock, lateExecutionLockFile, lateTransaction] = await Promise.all([
      inspectDirectFile(cache.path, storage.pipelineLock, { required: false, maxBytes: MAX_LOCK_BYTES, read: false }),
      inspectDirectFile(cache.path, storage.operationLock, { required: false, maxBytes: MAX_LOCK_BYTES, read: false }),
      inspectDirectFile(cache.path, storage.executionLock, { required: false, maxBytes: MAX_LOCK_BYTES }),
      inspectDirectFile(cache.path, storage.transactionJournal, { required: false, maxBytes: MAX_STATE_BYTES, read: false })
    ]);
    if (lateLock || lateOperationLock || await activeExecutionLock(lateExecutionLockFile) || lateTransaction) {
      fail('STATE_CHANGED_DURING_READ', '项目状态在检查期间发生变化，请重试', { status: 409 });
    }
    await Promise.all([
      verifyDirectFileSnapshot(cache.path, storage.imageQueue, queueFile),
      verifyDirectFileSnapshot(cache.path, storage.builtinPromptPreset, presetFile),
      verifyDirectFileSnapshot(cache.path, storage.imageProgress, progressFile),
      ...(queueInfo.usesCurrentFormalAssets && formalAssetsFile
        ? [verifyDirectFileSnapshot(cache.path, storage.formalAssets, formalAssetsFile)]
        : []),
      ...(queueInfo.usesCurrentFormalAssets && externalRegistrationFile
        ? [verifyDirectFileSnapshot(
          cache.path,
          storage.externalAssetRegistration,
          externalRegistrationFile
        )]
        : [])
    ]);
    await verifyPreparedGenerationPoolSnapshot({
      cache, poolStatePath, poolStateFile, inspectDirectFile,
      verifyDirectFileSnapshot, maxBytes: MAX_LOCK_BYTES, fail
    });
    await verifyDirectoryIdentity(cache, 'STATE_CHANGED_DURING_READ', '项目 Cache 在检查期间发生变化，请重试');
    await verifyDirectoryIdentity(project, 'PROJECT_ROOT_CHANGED', '项目根在检查期间发生变化，请重试');
    return {
      project,
      cache,
      storage,
      summary: publicSummary({
        ...base,
        status: batchStatus.reasonCode ? 'completed' : 'ready',
        reasonCode: batchStatus.reasonCode ?? 'READY'
      })
    };
  };

  const getStatus = async (request) => (await inspect(request)).summary;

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

  // Cancel is deliberately different from pause.  For v5 it can also recover
  // an orphaned worker claim: a crashed desktop worker never gets a chance to
  // run fail-and-next, so the service must revoke that claim itself.
  const cancelCurrent = async ({ projectId } = {}) => {
    const project = await validateProjectRoot(projectId, resolveProjectRoot);
    const cacheTarget = await resolveProjectScreenplayRoot(project.path);
    const cache = await inspectDirectory(dirname(cacheTarget), basename(cacheTarget));
    const storage = screenplayStoragePaths(cache.path);
    const preparedCancel = await forceCancelPreparedGeneration({
      projectId,
      projectRoot: project.path,
      cache,
      storage,
      inspectDirectFile,
      parseJsonFile,
      validateQueue,
      validateProgress,
      validateLock,
      maxLockBytes: MAX_LOCK_BYTES,
      HandoffError: CodexImagegenHandoffError,
      fail,
      releaseExecution: async (execution) => releaseBuiltinExecution({
        projectId, cacheDir: cache.path, storage, execution
      })
    });
    if (preparedCancel) return preparedCancel;
    const initialLockFile = await inspectDirectFile(cache.path, storage.pipelineLock, { required: false, maxBytes: MAX_LOCK_BYTES });
    if (initialLockFile) {
      const initialLock = validateLock(parseJsonFile(initialLockFile, '流水线锁'));
      if (initialLock.kind !== 'image_generation' || initialLock.leaseMode !== 'durable') {
        fail('IMAGEGEN_NOT_ACTIVE', '当前没有可取消的内置出图项');
      }
      await pauseCurrent({ projectId });
    }

    const [queueFile, progressFile, lockFile, executionLockFile] = await Promise.all([
      inspectDirectFile(cache.path, storage.imageQueue),
      inspectDirectFile(cache.path, storage.imageProgress),
      inspectDirectFile(cache.path, storage.pipelineLock, { required: false, maxBytes: MAX_LOCK_BYTES }),
      inspectDirectFile(cache.path, storage.executionLock, { required: false, maxBytes: MAX_LOCK_BYTES })
    ]);
    if (lockFile) fail('IMAGEGEN_CANCEL_CONFLICT', '当前出图锁仍在变化，未取消队列');
    const queue = parseJsonFile(queueFile, '出图队列');
    const queueInfo = validateQueue(queue);
    const progress = parseJsonFile(progressFile, '出图进度');
    validateProgress(progress, queue, queueInfo);
    const pausedEntries = Object.entries(progress.items).filter(([, state]) => (
      isBuiltinTransitionMarker(state) && state.transition === 'pause_pending'
    ));
    if (pausedEntries.length > 1) fail('STATE_INVALID', '存在多个暂停标记，未取消队列');
    if (executionLockFile) {
      const execution = normalizeProjectExecutionLease(validateLock(parseJsonFile(executionLockFile, '项目执行租约')));
      if (execution.owner !== 'builtin-imagegen') {
        fail('IMAGEGEN_CANCEL_CONFLICT', '项目已由其他任务接管，未取消队列');
      }
      const released = await releaseBuiltinExecution({
        projectId, cacheDir: cache.path, storage, execution
      });
      if (released !== true) fail('IMAGEGEN_CANCEL_CONFLICT', '内置出图会话仍在变化，未取消队列');
    }
    // A dispatch can fail before the worker has claimed its first item. In that
    // case there is no pause marker to clear, but releasing this prepared lease
    // is precisely what makes the project dispatchable again.
    if (pausedEntries.length === 0) {
      if (executionLockFile) return Object.freeze({ projectId, cancelled: true });
      fail('IMAGEGEN_NOT_PAUSED', '当前没有可取消的内置出图派发');
    }
    const [key, marker] = pausedEntries[0];
    if (!queueInfo.keys.has(key)) fail('STATE_INVALID', '暂停标记不属于当前出图队列');
    progress.items[key] = { attemptLedger: marker.attemptLedger };
    await writeJsonAtomic(storage.imageProgress, progress);
    return Object.freeze({ projectId, cancelled: true });
  };

  // The production coordinator can be interrupted after it has acquired the
  // durable execution lease but before it has claimed a queue item. This is
  // intentionally narrower than cancelCurrent(): it releases only that exact
  // empty builtin execution and preserves the batch queue.
  const releasePreparedManagedExecution = async ({ projectId, executionId } = {}) => {
    if (typeof executionId !== 'string' || !/^execution-[a-f0-9]{32}$/u.test(executionId)) {
      fail('MANAGED_EXECUTION_ID_INVALID', '待回收的托管出图 execution 身份无效', { status: 400 });
    }
    const project = await validateProjectRoot(projectId, resolveProjectRoot);
    const cacheTarget = await resolveProjectScreenplayRoot(project.path);
    const cache = await inspectDirectory(dirname(cacheTarget), basename(cacheTarget));
    const storage = screenplayStoragePaths(cache.path);
    const executionFile = await inspectDirectFile(cache.path, storage.executionLock, {
      required: false,
      maxBytes: MAX_LOCK_BYTES
    });
    if (!executionFile) {
      return Object.freeze({ projectId, executionId, released: false, alreadyAbsent: true });
    }
    const execution = normalizeProjectExecutionLease(
      validateLock(parseJsonFile(executionFile, '项目执行租约'))
    );
    if (execution.owner !== 'builtin-imagegen' || execution.executionId !== executionId) {
      fail('MANAGED_EXECUTION_CHANGED', '待回收的托管出图 execution 已变化，未释放队列', {
        status: 409
      });
    }
    const result = await forceCancelPreparedGeneration({
      projectId,
      projectRoot: project.path,
      cache,
      storage,
      inspectDirectFile,
      parseJsonFile,
      validateQueue,
      validateProgress,
      validateLock,
      maxLockBytes: MAX_LOCK_BYTES,
      HandoffError: CodexImagegenHandoffError,
      fail,
      recoveryOnly: true,
      preserveRetryable: true,
      releaseExecution: async (lease) => releaseBuiltinExecution({
        projectId,
        cacheDir: cache.path,
        storage,
        execution: lease
      })
    });
    if (!result?.executionIsolated || result.executionId !== executionId
      || result.detectedDuringRecovery !== 0 || result.retryQueuedDuringRecovery !== 0) {
      fail(
        'MANAGED_EXECUTION_NOT_EMPTY',
        '托管出图 execution 已有图片 claim 或恢复证据，不能作为空派发回收',
        { status: 409 }
      );
    }
    return Object.freeze({ projectId, executionId, released: true });
  };

  const { recoverCurrent, abandonRecovery, resumeCurrent } = createImagegenRecoveryOperations({
    resolveProjectRoot, validateProjectRoot, inspectDirectory, inspectDirectFile, parseJsonFile,
    validateQueue, validateProgress, validateLock, maxLockBytes: MAX_LOCK_BYTES,
    HandoffError: CodexImagegenHandoffError, fail, releaseBuiltinExecution
  });

  const {
    createNativeBridgeHandoff,
    createManagedImagegenExecution,
    resolveNativeWorkerContext
  } =
    createNativeImagegenDispatchOperations({
      inspect,
      resolveProjectRoot,
      resolveWorkerScriptsRoot,
      resolveOrchestratorWorkingDirectory,
      beginProjectExecution
    });

  return Object.freeze({
    getStatus, pauseCurrent, resumeCurrent, cancelCurrent, recoverCurrent, abandonRecovery, discardQueue,
    createNativeBridgeHandoff, createManagedImagegenExecution, releasePreparedManagedExecution,
    resolveNativeWorkerContext
  });
}
