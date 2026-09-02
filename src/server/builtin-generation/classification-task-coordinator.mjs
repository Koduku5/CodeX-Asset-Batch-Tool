import { randomUUID } from 'node:crypto';

import { runWithProjectExecutionContext } from '../../../engine/scripts/lib/pipeline_runtime.mjs';
import { validateManagedExecutionId } from '../managed-codex-workspace/contracts.mjs';

import { isActiveTask, isClassificationTask } from './supervisor-policy.mjs';

export function createClassificationTaskCoordinator({
  classificationService,
  hasActiveProjectTask = () => false,
  builtinBatchService,
  acquirePipelineTask,
  releaseProjectExecution,
  fail,
  createTaskId = randomUUID,
  now = () => new Date(),
  reuseTimeoutMs = 5 * 60_000,
  releaseRetryDelays = [0, 50, 200, 1_000]
}) {
  if (!classificationService
    || typeof classificationService.assertAvailable !== 'function'
    || typeof classificationService.run !== 'function') {
    throw new TypeError('dedicated App Server classification service is required');
  }
  if (typeof hasActiveProjectTask !== 'function'
    || typeof acquirePipelineTask !== 'function'
    || typeof releaseProjectExecution !== 'function'
    || typeof fail !== 'function'
    || typeof createTaskId !== 'function'
    || typeof now !== 'function') {
    throw new TypeError('classification coordinator dependencies are invalid');
  }
  const reuseJobs = new Map();
  const classificationTasks = new Map();
  const pendingReleases = new Map();
  const pendingStarts = new Set();
  let shuttingDown = false;
  let shutdownPromise = null;
  const wait = (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs));
  const ensureAccepting = () => {
    if (shuttingDown) fail('CLASSIFICATION_COORDINATOR_STOPPING', '提示词分支协调器正在关闭');
  };
  const nextTaskId = () => {
    const token = String(createTaskId() ?? '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/u.test(token)) {
      fail('CLASSIFICATION_TASK_ID_INVALID', '提示词分支任务编号生成失败');
    }
    return `task-classification-${token}`;
  };

  const releaseWithRetry = async (lease) => {
    let lastError = null;
    for (const delayMs of releaseRetryDelays) {
      if (delayMs > 0) await wait(delayMs);
      try {
        await releaseProjectExecution(lease);
        return;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError ?? new Error('项目执行租约释放失败');
  };

  const releaseOwnedLease = async (projectId, lease) => {
    try {
      await releaseWithRetry(lease);
      if (pendingReleases.get(projectId)?.lease === lease) pendingReleases.delete(projectId);
    } catch (error) {
      pendingReleases.set(projectId, { lease, error });
      throw error;
    }
  };

  const drainPendingRelease = async (projectId) => {
    const pending = pendingReleases.get(projectId);
    if (!pending) return false;
    if (!pending.releasePromise) {
      pending.releasePromise = releaseOwnedLease(projectId, pending.lease);
    }
    await pending.releasePromise;
    return true;
  };

  const publicTask = (task) => Object.freeze({
    taskId: task.taskId,
    projectId: task.projectId,
    action: 'classify-prompt-branches',
    status: task.status,
    startedAt: task.startedAt,
    endedAt: task.endedAt,
    log: Object.freeze({ text: task.logText }),
    errorCode: task.errorCode,
    errorMessage: task.errorMessage
  });

  const tasksFor = (projectId) => [...classificationTasks.values()]
    .filter((task) => task.projectId === projectId)
    .map(publicTask);
  const taskForRun = (projectId, run) => run.classificationTaskId
    ? tasksFor(projectId).find((task) => task.taskId === run.classificationTaskId) ?? null
    : null;
  const activeClassificationTask = (projectId) => tasksFor(projectId).find(isActiveTask) ?? null;

  const normalizeRunContext = (value) => {
    if (value === null || value === undefined) return null;
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).sort().join('\0')
        !== ['runId', 'expectedPresetConfirmedAt', 'runCreatedAt'].sort().join('\0')
      || !/^builtin-run-[a-f0-9]{32}$/u.test(value.runId)
      || ![value.expectedPresetConfirmedAt, value.runCreatedAt].every((timestamp) => (
        typeof timestamp === 'string'
        && Number.isFinite(Date.parse(timestamp))
        && new Date(timestamp).toISOString() === timestamp
      ))) {
      fail('CLASSIFICATION_RUN_CONTEXT_INVALID', '提示词分支任务缺少冻结 run 身份');
    }
    return Object.freeze({ ...value });
  };

  const performStartClassification = async (projectId, rawRunContext = null) => {
    ensureAccepting();
    const runContext = normalizeRunContext(rawRunContext);
    const existingTask = [...classificationTasks.values()].find((candidate) => (
      candidate.projectId === projectId && isActiveTask(candidate)
    ));
    if (existingTask) {
      if (runContext && existingTask.runContext?.runId !== runContext.runId) {
        fail('CLASSIFICATION_RUN_MISMATCH', '活动分类任务属于另一个冻结 run');
      }
      return publicTask(existingTask);
    }
    await drainPendingRelease(projectId);
    await classificationService.assertAvailable();
    ensureAccepting();
    if (await hasActiveProjectTask(projectId)) {
      fail('PROJECT_TASK_BUSY', '项目正在执行其他后台任务，请等待任务结束');
    }
    let lease = null;
    try {
      lease = await acquirePipelineTask({ projectId, action: 'classify-prompt-branches' });
      ensureAccepting();
      const executionId = validateManagedExecutionId(lease?.executionId);
      const taskId = nextTaskId();
      const controller = new AbortController();
      const task = {
        taskId,
        projectId,
        action: 'classify-prompt-branches',
        status: 'running',
        startedAt: now().toISOString(),
        endedAt: null,
        logText: '正在通过 Codex App Server 判断提示词分支',
        errorCode: null,
        errorMessage: '',
        runContext,
        controller,
        operation: null
      };
      classificationTasks.set(taskId, task);
      const runClassification = () => classificationService.run({
        taskId,
        projectId,
        executionId,
        ...(runContext ?? {}),
        signal: controller.signal,
        onProgress(progress) {
          if (task.status !== 'running') return;
          const phase = typeof progress?.phase === 'string' ? progress.phase : 'running';
          const unitKey = typeof progress?.unitKey === 'string' ? progress.unitKey : '';
          task.logText = unitKey ? `${phase}：${unitKey}` : phase;
        }
      });
      task.operation = (async () => {
        let result = null;
        let operationError = null;
        try {
          result = lease
            ? await runWithProjectExecutionContext(lease, runClassification)
            : await runClassification();
        } catch (error) {
          operationError = error;
        }
        try {
          if (lease) await releaseOwnedLease(projectId, lease);
        } catch (releaseError) {
          operationError = operationError
            ? new AggregateError(
                [operationError, releaseError],
                '提示词分支 App Server 任务失败且项目执行租约待释放'
              )
            : Object.assign(
                new Error('提示词分支 App Server 任务已结束，但项目执行租约待释放', {
                  cause: releaseError
                }),
                { code: 'CLASSIFICATION_LEASE_RELEASE_FAILED' }
              );
        }
        const interrupted = controller.signal.aborted
          && ['CLASSIFICATION_INTERRUPTED', 'CODEX_CLASSIFICATION_ABORTED']
            .includes(String(operationError?.code ?? ''));
        if (operationError) {
          task.status = interrupted ? 'paused' : 'failed';
          task.errorCode = String(operationError?.code ?? '') || null;
          task.errorMessage = String(operationError?.message ?? '提示词分支分类失败')
            .replace(/[\u0000-\u001f\u007f]/gu, ' ')
            .trim()
            .slice(0, 500);
          task.logText = interrupted ? '提示词分支任务已安全停止' : task.errorMessage;
        } else {
          task.status = 'succeeded';
          task.logText = '提示词分支判断与最终队列落账已完成';
          task.result = result;
        }
        task.endedAt = now().toISOString();
        return publicTask(task);
      })();
      void task.operation.catch(() => {});
      return publicTask(task);
    } catch (error) {
      if (lease) {
        try {
          await releaseOwnedLease(projectId, lease);
        } catch (releaseError) {
          throw new AggregateError([error, releaseError], '提示词分支任务启动失败且执行租约待释放');
        }
      }
      throw error;
    }
  };

  const startClassification = (projectId, runContext = null) => {
    ensureAccepting();
    const operation = performStartClassification(projectId, runContext);
    pendingStarts.add(operation);
    void operation.then(
      () => pendingStarts.delete(operation),
      () => pendingStarts.delete(operation)
    );
    return operation;
  };

  const pauseClassificationTask = async (taskId, reason = '提示词分支任务已暂停') => {
    const task = classificationTasks.get(taskId);
    if (!task || !isClassificationTask(task)) return null;
    if (isActiveTask(task)) {
      const interrupted = Object.assign(new Error(reason), { code: 'CLASSIFICATION_INTERRUPTED' });
      task.controller.abort(interrupted);
      await task.operation;
    }
    return publicTask(task);
  };

  const abortProjectClassification = async (projectId, reason = '提示词分支任务已取消') => {
    const task = [...classificationTasks.values()].find((candidate) => (
      candidate.projectId === projectId && isActiveTask(candidate)
    ));
    if (!task) return false;
    await pauseClassificationTask(task.taskId, reason);
    return true;
  };

  const settleReuseJob = (job) => {
    job.state = job.operationError ? 'rejected' : 'fulfilled';
    job.error = job.operationError;
  };

  const runReuseJob = async (projectId, job) => {
    let lease = null;
    try {
      lease = await acquirePipelineTask({ projectId, action: 'classify-prompt-branches' });
      const reuse = () => builtinBatchService.tryReuseClassification({
        projectId,
        signal: job.controller.signal,
        ...(job.runIdentity ?? {})
      });
      job.result = lease ? await runWithProjectExecutionContext(lease, reuse) : await reuse();
    } catch (error) {
      job.operationError = error;
    }
    if (lease) {
      try {
        await releaseOwnedLease(projectId, lease);
      } catch (error) {
        job.state = 'cleanup';
        job.cleanupError = error;
        return;
      }
    }
    settleReuseJob(job);
  };

  const finishReusableJob = async (projectId, job, { discard = false } = {}) => {
    if (job.state === 'running') return { pending: true, reused: false };
    if (job.state === 'cleanup') {
      await drainPendingRelease(projectId);
      settleReuseJob(job);
    }
    reuseJobs.delete(projectId);
    if (discard) return { discarded: true };
    if (job.state === 'rejected') throw job.error;
    return job.result;
  };

  const discardMismatchedJob = async (projectId, job) => {
    if (job.state === 'running') job.controller.abort(new Error('提示词分支缓存复用已被新批次取代'));
    await job.promise;
    await finishReusableJob(projectId, job, { discard: true });
  };

  const tryReuseClassification = async (projectId, {
    jobKey = null,
    startIfMissing = true,
    runId = null,
    expectedPresetConfirmedAt = null,
    runCreatedAt = null
  } = {}) => {
    ensureAccepting();
    if (activeClassificationTask(projectId)) {
      fail('PROJECT_TASK_BUSY', '项目正在执行提示词分支任务，请等待任务结束');
    }
    if (typeof builtinBatchService.tryReuseClassification !== 'function') return { reused: false };
    let job = reuseJobs.get(projectId);
    if (job && job.jobKey !== jobKey) {
      await discardMismatchedJob(projectId, job);
      ensureAccepting();
      job = null;
    }
    if (job) {
      return finishReusableJob(projectId, job);
    }
    await drainPendingRelease(projectId);
    ensureAccepting();
    if (!startIfMissing) return { pending: false, reused: false };
    if (await hasActiveProjectTask(projectId)) {
      fail('PROJECT_TASK_BUSY', '项目正在执行其他后台任务，请等待任务结束');
    }
    if (typeof builtinBatchService.hasClassificationCache === 'function') {
      const hasCache = await builtinBatchService.hasClassificationCache({ projectId });
      ensureAccepting();
      if (!hasCache) return { reused: false, pendingCount: null };
    }
    const controller = new AbortController();
    job = {
      jobKey,
      runIdentity: runId === null && expectedPresetConfirmedAt === null && runCreatedAt === null
        ? null
        : { runId, expectedPresetConfirmedAt, runCreatedAt },
      controller,
      state: 'running',
      result: null,
      operationError: null,
      cleanupError: null,
      timer: null,
      promise: null
    };
    job.timer = setTimeout(() => controller.abort(new Error('提示词分支缓存复用超时')), reuseTimeoutMs);
    job.timer.unref?.();
    job.promise = runReuseJob(projectId, job).finally(() => clearTimeout(job.timer));
    reuseJobs.set(projectId, job);
    return { pending: true, reused: false };
  };

  const abortClassificationReuse = async (projectId) => {
    const job = reuseJobs.get(projectId);
    if (!job) return false;
    if (job.state === 'running') job.controller.abort(new Error('提示词分支缓存复用已取消'));
    await job.promise;
    try {
      await finishReusableJob(projectId, job);
    } catch (error) {
      if (error?.code !== 'CLASSIFICATION_INTERRUPTED') throw error;
    }
    return true;
  };

  const performShutdown = async () => {
    shuttingDown = true;
    const jobs = [...reuseJobs.entries()];
    const activeTasks = [...classificationTasks.values()].filter(isActiveTask);
    for (const [, job] of jobs) {
      if (job.state === 'running') job.controller.abort(new Error('提示词分支协调器已关闭'));
    }
    for (const task of activeTasks) {
      task.controller.abort(Object.assign(new Error('提示词分支协调器已关闭'), {
        code: 'CLASSIFICATION_INTERRUPTED'
      }));
    }
    await Promise.allSettled([
      ...jobs.map(([, job]) => job.promise),
      ...activeTasks.map((task) => task.operation),
      ...pendingStarts
    ]);
    const errors = [];
    for (const [projectId, job] of jobs) {
      if (job.state === 'cleanup') continue;
      try {
        await finishReusableJob(projectId, job);
      } catch (error) {
        if (error?.code !== 'CLASSIFICATION_INTERRUPTED') errors.push(error);
      }
    }
    for (const projectId of [...pendingReleases.keys()]) {
      try {
        await drainPendingRelease(projectId);
      } catch (error) {
        errors.push(error);
      }
    }
    for (const [projectId, job] of jobs) {
      if (reuseJobs.get(projectId) !== job || job.state !== 'cleanup'
        || pendingReleases.has(projectId)) continue;
      try {
        await finishReusableJob(projectId, job);
      } catch (error) {
        if (error?.code !== 'CLASSIFICATION_INTERRUPTED') errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, '提示词分支协调器关闭时未能完成全部清理');
    return true;
  };

  const shutdown = () => {
    if (!shutdownPromise) shutdownPromise = performShutdown();
    return shutdownPromise;
  };

  return Object.freeze({
    tasksFor, taskForRun, activeClassificationTask, startClassification,
    pauseClassificationTask, abortProjectClassification,
    tryReuseClassification, abortClassificationReuse, shutdown
  });
}
