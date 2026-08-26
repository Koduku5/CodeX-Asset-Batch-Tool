import { runWithProjectExecutionContext } from '../../../engine/scripts/lib/pipeline_runtime.mjs';

import { isActiveTask, isClassificationTask } from './supervisor-policy.mjs';

export function createClassificationTaskCoordinator({
  taskRunner,
  builtinBatchService,
  acquirePipelineTask,
  releaseProjectExecution,
  fail,
  reuseTimeoutMs = 5 * 60_000,
  releaseRetryDelays = [0, 50, 200, 1_000]
}) {
  const reuseJobs = new Map();
  const pendingReleases = new Map();
  const pendingStarts = new Set();
  let shuttingDown = false;
  let shutdownPromise = null;
  const wait = (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs));
  const ensureAccepting = () => {
    if (shuttingDown) fail('CLASSIFICATION_COORDINATOR_STOPPING', '提示词分支协调器正在关闭');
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

  const tasksFor = (projectId) => taskRunner.listTasks({ projectId }).filter(isClassificationTask);
  const taskForRun = (projectId, run) => run.classificationTaskId
    ? tasksFor(projectId).find((task) => task.taskId === run.classificationTaskId) ?? null
    : null;
  const activeClassificationTask = (projectId) => tasksFor(projectId).find(isActiveTask) ?? null;

  const performStartClassification = async (projectId) => {
    ensureAccepting();
    const existing = activeClassificationTask(projectId);
    if (existing) return existing;
    await drainPendingRelease(projectId);
    ensureAccepting();
    if (taskRunner.hasActiveTask(projectId)) {
      fail('PROJECT_TASK_BUSY', '项目正在执行其他后台任务，请等待任务结束');
    }
    let lease = null;
    try {
      lease = await acquirePipelineTask({ projectId, action: 'classify-prompt-branches' });
      ensureAccepting();
      return taskRunner.startTask({
        projectId,
        action: 'classify-prompt-branches',
        workbookEpisodeStart: null,
        workbookEpisodeEnd: null,
        workbookAssetTypes: []
      }, { executionLease: lease });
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

  const startClassification = (projectId) => {
    ensureAccepting();
    const operation = performStartClassification(projectId);
    pendingStarts.add(operation);
    void operation.then(
      () => pendingStarts.delete(operation),
      () => pendingStarts.delete(operation)
    );
    return operation;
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
        signal: job.controller.signal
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
    startIfMissing = true
  } = {}) => {
    ensureAccepting();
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
    if (taskRunner.hasActiveTask(projectId)) {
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
    for (const [, job] of jobs) {
      if (job.state === 'running') job.controller.abort(new Error('提示词分支协调器已关闭'));
    }
    await Promise.allSettled([
      ...jobs.map(([, job]) => job.promise),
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
    tryReuseClassification, abortClassificationReuse, shutdown
  });
}
