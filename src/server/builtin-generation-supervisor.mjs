import { randomUUID } from 'node:crypto';

import { builtinGenerationPublicStatus } from './builtin-generation/public-status.mjs';
import {
  ATTENTION_HANDOFF_REASONS,
  isActiveTask,
  isClassificationTask,
  isTime,
  PERMANENT_ERROR_CODES,
  PREPARATION_REQUIRED_REASONS,
  RECOVERABLE_HANDOFF_REASONS,
  safeSupervisorMessage,
  TERMINAL_PHASES
} from './builtin-generation/supervisor-policy.mjs';
import {
  createBuiltinGenerationSupervisorStore,
  createProjectSerialExecutor
} from './builtin-generation/supervisor-store.mjs';
import {
  createBuiltinGenerationRun,
  makeDispatchAttemptId,
  makeRunId,
  nextRetryTime,
  updateBuiltinGenerationRun
} from './builtin-generation/supervisor-state.mjs';

export class BuiltinGenerationSupervisorError extends Error {
  constructor(code, message, { status = 409, cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'BuiltinGenerationSupervisorError';
    this.code = code;
    this.status = status;
  }
}

const fail = (code, message, options) => {
  throw new BuiltinGenerationSupervisorError(code, message, options);
};
const projectTaskIsBusy = (error) => String(error?.code ?? '') === 'PROJECT_TASK_BUSY';
export function createBuiltinGenerationSupervisor({
  resolveProjectRoot,
  scanProjects,
  builtinBatchService,
  imagegenHandoffService,
  taskRunner,
  acquirePipelineTask = async () => null,
  releaseProjectExecution = async () => false,
  now = () => new Date(),
  createUuid = randomUUID,
  random = Math.random,
  retryBaseMs = 5_000,
  retryMaxMs = 120_000,
  // A newly submitted Codex desktop turn can spend several minutes loading
  // its project skill and starting the first ImageGen worker.  Reclaiming the
  // prepared execution after 30 seconds invalidates the ticket while that
  // legitimate turn is still booting and creates an endless redispatch loop.
  handoffPendingMs = 10 * 60_000
} = {}) {
  if (typeof resolveProjectRoot !== 'function' || typeof scanProjects !== 'function') {
    throw new TypeError('project resolution dependencies are required');
  }
  if (!builtinBatchService || !imagegenHandoffService || !taskRunner) {
    throw new TypeError('builtin generation supervisor services are required');
  }
  const withProjectSerial = createProjectSerialExecutor();
  const { readRun, writeRun } = createBuiltinGenerationSupervisorStore({
    resolveProjectRoot,
    fail
  });

  const tasksFor = (projectId) => taskRunner.listTasks({ projectId })
    .filter(isClassificationTask);
  const taskForRun = (projectId, run) => {
    if (!run.classificationTaskId) return null;
    return tasksFor(projectId).find((task) => task.taskId === run.classificationTaskId) ?? null;
  };
  const activeClassificationTask = (projectId) => tasksFor(projectId).find(isActiveTask) ?? null;

  const startClassification = async (projectId) => {
    const existing = activeClassificationTask(projectId);
    if (existing) return existing;
    if (taskRunner.hasActiveTask(projectId)) {
      fail('PROJECT_TASK_BUSY', '项目正在执行其他后台任务，请等待任务结束');
    }
    let lease = null;
    try {
      lease = await acquirePipelineTask({ projectId, action: 'classify-prompt-branches' });
      return taskRunner.startTask({
        projectId,
        action: 'classify-prompt-branches',
        workbookEpisodeStart: null,
        workbookEpisodeEnd: null,
        workbookAssetTypes: []
      }, { executionLease: lease });
    } catch (error) {
      if (lease) await releaseProjectExecution(lease).catch(() => {});
      throw error;
    }
  };

  const scheduleRetry = async (projectId, run, error) => {
    const attempt = run.recoveryAttempt + 1;
    const currentTime = now();
    const next = updateBuiltinGenerationRun(run, {
      phase: 'recovering',
      recoveryAttempt: attempt,
      nextRetryAt: nextRetryTime(currentTime, attempt, {
        baseMs: retryBaseMs,
        maxMs: retryMaxMs,
        random
      }),
      lastError: safeSupervisorMessage(error, '任务暂时未能继续'),
      dispatchAttemptId: null,
      dispatchStartedAt: null
    }, currentTime.toISOString());
    await writeRun(projectId, next);
    return next;
  };

  const markAttention = async (projectId, run, error) => {
    const current = updateBuiltinGenerationRun(run, {
      phase: 'attention-required',
      nextRetryAt: null,
      lastError: safeSupervisorMessage(error, '任务需要人工处理')
    }, now().toISOString());
    await writeRun(projectId, current);
    return current;
  };

  const due = (run) => !run.nextRetryAt || Date.parse(run.nextRetryAt) <= now().getTime();

  const pauseGenerationIfNeeded = async (projectId, handoff) => {
    if (handoff.reasonCode === 'USER_PAUSED') return;
    if (handoff.status === 'active'
      || Number(handoff.counts?.active ?? 0) > 0
      || handoff.reasonCode === 'HANDOFF_PENDING') {
      await imagegenHandoffService.pauseCurrent({ projectId });
    } else if (handoff.reasonCode === 'ACTIVE_STATE_UNOWNED') {
      await imagegenHandoffService.cancelCurrent({ projectId });
    }
  };

  const publicStatus = (projectId, run, handoff, preset) => builtinGenerationPublicStatus({
    projectId, run, handoff, preset
  });

  const reconcileLocked = async (projectId, initialRun = null) => {
    let run = initialRun ?? await readRun(projectId);
    const preset = await builtinBatchService.readPreset({ projectId });
    let handoff = await imagegenHandoffService.getStatus({ projectId });
    if (!run) return publicStatus(projectId, null, handoff, preset);

    const save = async (changes) => {
      run = updateBuiltinGenerationRun(run, changes, now().toISOString());
      await writeRun(projectId, run);
    };

    if (run.desiredState === 'paused') {
      const task = activeClassificationTask(projectId);
      if (task) await taskRunner.pauseTask(task.taskId);
      await pauseGenerationIfNeeded(projectId, handoff);
      handoff = await imagegenHandoffService.getStatus({ projectId });
      await save({ phase: Number(handoff.counts?.active ?? 0) > 0 ? 'pausing' : 'paused' });
      return publicStatus(projectId, run, handoff, preset);
    }

    if (run.desiredState === 'cancelled') {
      const task = activeClassificationTask(projectId);
      if (task) {
        await taskRunner.pauseTask(task.taskId);
        await save({ phase: 'pausing' });
        return publicStatus(projectId, run, handoff, preset);
      }
      try {
        await pauseGenerationIfNeeded(projectId, handoff);
        handoff = await imagegenHandoffService.getStatus({ projectId });
        if (Number(handoff.counts?.active ?? 0) > 0) {
          await save({ phase: 'pausing' });
          return publicStatus(projectId, run, handoff, preset);
        }
        if (RECOVERABLE_HANDOFF_REASONS.has(handoff.reasonCode) || handoff.reasonCode === 'USER_PAUSED') {
          await imagegenHandoffService.cancelCurrent({ projectId });
          handoff = await imagegenHandoffService.getStatus({ projectId });
        }
        if (handoff.queueEstablished && handoff.reasonCode !== 'QUEUE_CANCELLED') {
          await imagegenHandoffService.discardQueue({ projectId });
          handoff = await imagegenHandoffService.getStatus({ projectId });
        }
      } catch (error) {
        if (!projectTaskIsBusy(error)) throw error;
        await save({ phase: 'pausing', nextRetryAt: null, lastError: '' });
        return publicStatus(projectId, run, handoff, preset);
      }
      await save({ phase: 'cancelled', nextRetryAt: null });
      return publicStatus(projectId, run, handoff, preset);
    }

    if (run.mode === 'reuse-or-build'
      && (run.phase === 'waiting-safe-stop'
        || (PREPARATION_REQUIRED_REASONS.has(handoff.reasonCode)
          && Number(handoff.counts?.active ?? 0) > 0))) {
      if (Number(handoff.counts?.active ?? 0) > 0) {
        await pauseGenerationIfNeeded(projectId, handoff);
        await save({ phase: 'waiting-safe-stop' });
        return publicStatus(projectId, run, await imagegenHandoffService.getStatus({ projectId }), preset);
      }
      if (RECOVERABLE_HANDOFF_REASONS.has(handoff.reasonCode) || handoff.reasonCode === 'USER_PAUSED') {
        await imagegenHandoffService.cancelCurrent({ projectId });
        handoff = await imagegenHandoffService.getStatus({ projectId });
      }
      await save({ phase: 'preparing' });
    }

    if (run.mode === 'reclassify-selected' && run.classificationInvalidatedAt === null) {
      const activeTask = activeClassificationTask(projectId);
      if (activeTask) {
        await taskRunner.pauseTask(activeTask.taskId);
        await save({ phase: 'waiting-safe-stop' });
        return publicStatus(projectId, run, handoff, preset);
      }
      if (handoff.status === 'active' || Number(handoff.counts?.active ?? 0) > 0) {
        await pauseGenerationIfNeeded(projectId, handoff);
        await save({ phase: 'waiting-safe-stop' });
        return publicStatus(projectId, run, await imagegenHandoffService.getStatus({ projectId }), preset);
      }
      if (RECOVERABLE_HANDOFF_REASONS.has(handoff.reasonCode) || handoff.reasonCode === 'USER_PAUSED') {
        await imagegenHandoffService.cancelCurrent({ projectId });
      }
      await builtinBatchService.invalidateClassificationCache({ projectId });
      await save({
        phase: 'preparing',
        classificationInvalidatedAt: now().toISOString(),
        classificationTaskId: null,
        nextRetryAt: null,
        lastError: ''
      });
      handoff = await imagegenHandoffService.getStatus({ projectId });
    }

    const trackedTask = taskForRun(projectId, run);
    const preparedByCurrentRun = run.classificationTaskId
      ? trackedTask?.status === 'succeeded'
      : run.mode !== 'reclassify-selected';
    if (preparedByCurrentRun && handoff.status === 'completed') {
      await save({ phase: 'completed', nextRetryAt: null, lastError: '' });
      return publicStatus(projectId, run, handoff, preset);
    }
    if (preparedByCurrentRun && handoff.status === 'active') {
      await save({ phase: 'generating', recoveryAttempt: 0, nextRetryAt: null, lastError: '' });
      return publicStatus(projectId, run, handoff, preset);
    }
    if (preparedByCurrentRun && handoff.reasonCode === 'USER_PAUSED') {
      if (Number(handoff.counts?.active ?? 0) > 0) {
        await save({ phase: 'recovering' });
        return publicStatus(projectId, run, handoff, preset);
      }
      await imagegenHandoffService.resumeCurrent({ projectId });
      handoff = await imagegenHandoffService.getStatus({ projectId });
    }
    if (preparedByCurrentRun && handoff.reasonCode === 'ACTIVE_STATE_UNOWNED') {
      run = await markAttention(projectId, run,
        new Error('内置出图会话异常结束，已停止自动重新派发；请点击继续任务后重试'));
      return publicStatus(projectId, run, handoff, preset);
    }
    if (preparedByCurrentRun && handoff.reasonCode === 'HANDOFF_PENDING') {
      const startedAt = run.dispatchStartedAt ? Date.parse(run.dispatchStartedAt) : now().getTime();
      if (now().getTime() - startedAt >= handoffPendingMs) {
        await imagegenHandoffService.cancelCurrent({ projectId });
        run = await scheduleRetry(projectId, run, new Error('Codex 会话未在接管窗口内领取任务'));
      } else {
        await save({ phase: 'dispatching' });
      }
      return publicStatus(projectId, run, await imagegenHandoffService.getStatus({ projectId }), preset);
    }
    if (preparedByCurrentRun && handoff.status === 'ready') {
      if (run.phase === 'recovering' && !due(run)) {
        return publicStatus(projectId, run, handoff, preset);
      }
      await save({ phase: 'queue-ready', recoveryAttempt: 0, nextRetryAt: null, lastError: '' });
      return publicStatus(projectId, run, handoff, preset);
    }

    const task = trackedTask;
    if (task && isActiveTask(task)) {
      await save({ phase: 'classifying' });
      return publicStatus(projectId, run, handoff, preset);
    }
    if (task?.status === 'succeeded') {
      if (PREPARATION_REQUIRED_REASONS.has(handoff.reasonCode)) {
        if (!due(run)) return publicStatus(projectId, run, handoff, preset);
        run = await scheduleRetry(
          projectId,
          run,
          new Error(handoff.message || '分类结果正在完成最终队列落账')
        );
        return publicStatus(projectId, run, handoff, preset);
      }
      if (ATTENTION_HANDOFF_REASONS.has(handoff.reasonCode)) {
        return publicStatus(projectId, await markAttention(
          projectId,
          run,
          new Error(handoff.message || '分类任务已结束，但最终队列未就绪')
        ), handoff, preset);
      }
    } else if (task && ['failed', 'paused'].includes(task.status)) {
      await save({ classificationTaskId: null });
      run = await scheduleRetry(projectId, run, new Error('提示词分支任务中断，将从检查点自动恢复'));
      return publicStatus(projectId, run, handoff, preset);
    } else if (run.classificationTaskId && !task) {
      await save({ classificationTaskId: null });
    }

    if (!due(run)) return publicStatus(projectId, run, handoff, preset);
    if (!preset || preset.confirmedAt !== run.presetConfirmedAt) {
      return publicStatus(projectId, await markAttention(
        projectId,
        run,
        new Error('批次配置已变化，请保存当前配置后重新开始任务')
      ), handoff, preset);
    }
    let started;
    try {
      started = await startClassification(projectId);
    } catch (error) {
      if (run.mode !== 'reclassify-selected' || !projectTaskIsBusy(error)) throw error;
      await save({ phase: 'waiting-safe-stop', nextRetryAt: null, lastError: '' });
      return publicStatus(projectId, run, handoff, preset);
    }
    await save({
      phase: 'classifying',
      classificationTaskId: started.taskId,
      nextRetryAt: null,
      lastError: ''
    });
    return publicStatus(projectId, run, handoff, preset);
  };

  const reconcile = (projectId) => withProjectSerial(projectId, async () => {
    const run = await readRun(projectId);
    try {
      return await reconcileLocked(projectId, run);
    } catch (error) {
      if (!run) throw error;
      return recoverFromError(projectId, run, error);
    }
  });

  const recoverFromError = async (projectId, run, error) => {
    const code = String(error?.code ?? '');
    const next = PERMANENT_ERROR_CODES.has(code)
      ? await markAttention(projectId, run, error)
      : await scheduleRetry(projectId, run, error);
    const [handoff, preset] = await Promise.all([
      imagegenHandoffService.getStatus({ projectId }).catch(() => null),
      builtinBatchService.readPreset({ projectId }).catch(() => null)
    ]);
    return publicStatus(projectId, next, handoff, preset);
  };

  const start = ({ projectId, mode, expectedPresetConfirmedAt }) => withProjectSerial(projectId, async () => {
    if (!['reuse-or-build', 'reclassify-selected'].includes(mode)) {
      fail('INVALID_RUN_MODE', '内置出图任务模式无效', { status: 400 });
    }
    if (!isTime(expectedPresetConfirmedAt)) {
      fail('INVALID_PRESET_REVISION', '批次配置确认时间无效', { status: 400 });
    }
    const preset = await builtinBatchService.readPreset({ projectId });
    if (!preset || preset.confirmedAt !== expectedPresetConfirmedAt) {
      fail('PRESET_REVISION_MISMATCH', '批次配置已变化，未启动旧配置任务');
    }
    const timestamp = now().toISOString();
    let run = createBuiltinGenerationRun({
      runId: makeRunId(createUuid()),
      mode,
      presetConfirmedAt: expectedPresetConfirmedAt,
      now: timestamp
    });
    await writeRun(projectId, run);
    try {
      return await reconcileLocked(projectId, run);
    } catch (error) {
      return recoverFromError(projectId, run, error);
    }
  });

  const continueRun = ({ projectId }) => withProjectSerial(projectId, async () => {
    let run = await readRun(projectId);
    const preset = await builtinBatchService.readPreset({ projectId });
    if (!preset) fail('BUILTIN_PRESET_REQUIRED', '请先保存批次配置');
    const handoff = await imagegenHandoffService.getStatus({ projectId });
    if (!run) {
      if (Number(handoff.counts?.pending ?? 0) < 1
        || !['ready', 'active', 'blocked'].includes(handoff.status)) {
        fail('RUN_NOT_CONTINUABLE', '当前没有可继续的未完成队列');
      }
      const timestamp = now().toISOString();
      run = createBuiltinGenerationRun({
        runId: makeRunId(createUuid()),
        mode: 'reuse-or-build',
        presetConfirmedAt: preset.confirmedAt,
        now: timestamp
      });
    } else if (TERMINAL_PHASES.has(run.phase)) {
      fail('RUN_NOT_CONTINUABLE', '当前任务已经进入终态');
    } else if (preset.confirmedAt !== run.presetConfirmedAt) {
      fail('PRESET_REVISION_MISMATCH', '界面配置已变化，请保存并开始新任务');
    }
    if (handoff.reasonCode === 'ACTIVE_STATE_UNOWNED') await imagegenHandoffService.cancelCurrent({ projectId });
    run = updateBuiltinGenerationRun(run, {
      desiredState: 'running',
      phase: 'recovering',
      nextRetryAt: null,
      lastError: ''
    }, now().toISOString());
    await writeRun(projectId, run);
    return reconcileLocked(projectId, run);
  });

  const pause = ({ projectId }) => withProjectSerial(projectId, async () => {
    let run = await readRun(projectId);
    const preset = await builtinBatchService.readPreset({ projectId });
    if (!run) {
      if (!preset) fail('RUN_NOT_PAUSABLE', '当前没有可暂停的任务');
      const timestamp = now().toISOString();
      run = createBuiltinGenerationRun({
        runId: makeRunId(createUuid()),
        mode: 'reuse-or-build',
        presetConfirmedAt: preset.confirmedAt,
        now: timestamp
      });
    }
    if (TERMINAL_PHASES.has(run.phase)) fail('RUN_NOT_PAUSABLE', '当前任务已经进入终态');
    run = updateBuiltinGenerationRun(run, {
      desiredState: 'paused',
      phase: 'pausing',
      nextRetryAt: null
    }, now().toISOString());
    await writeRun(projectId, run);
    return reconcileLocked(projectId, run);
  });

  const cancel = ({ projectId }) => withProjectSerial(projectId, async () => {
    let existing = await readRun(projectId);
    if (!existing) {
      const [preset, handoff] = await Promise.all([
        builtinBatchService.readPreset({ projectId }),
        imagegenHandoffService.getStatus({ projectId })
      ]);
      if (!preset || handoff.queueEstablished !== true || handoff.status === 'completed') {
        fail('RUN_NOT_CANCELLABLE', '当前没有可取消的任务');
      }
      const timestamp = now().toISOString();
      existing = createBuiltinGenerationRun({
        runId: makeRunId(createUuid()),
        mode: 'reuse-or-build',
        presetConfirmedAt: preset.confirmedAt,
        now: timestamp
      });
    }
    let run = updateBuiltinGenerationRun(existing, {
      desiredState: 'cancelled',
      phase: 'pausing',
      nextRetryAt: null
    }, now().toISOString());
    await writeRun(projectId, run);
    return reconcileLocked(projectId, run);
  });

  const listPendingActions = async () => {
    const projects = await scanProjects();
    const actions = [];
    for (const project of projects) {
      const projectId = project?.metadata?.projectId;
      if (!projectId || !project.rootPath) continue;
      const run = await readRun(projectId).catch(() => null);
      if (!run || TERMINAL_PHASES.has(run.phase)) continue;
      const status = await reconcile(projectId);
      if (status.desiredState === 'running' && status.phase === 'queue-ready') {
        actions.push(Object.freeze({ projectId, runId: status.runId, action: 'dispatch' }));
      }
    }
    return Object.freeze(actions);
  };

  const prepareDispatch = ({ projectId, runId }) => withProjectSerial(projectId, async () => {
    let run = await readRun(projectId);
    if (!run || run.runId !== runId || run.desiredState !== 'running') {
      fail('DISPATCH_RUN_STALE', '内置出图派发任务已经变化');
    }
    const status = await reconcileLocked(projectId, run);
    run = await readRun(projectId);
    if (status.phase !== 'queue-ready') fail('DISPATCH_NOT_READY', status.message);
    const handoff = await imagegenHandoffService.createNativeBridgeHandoff({ projectId });
    const attemptId = makeDispatchAttemptId(createUuid());
    run = updateBuiltinGenerationRun(run, {
      phase: 'dispatching',
      dispatchAttempt: run.dispatchAttempt + 1,
      dispatchAttemptId: attemptId,
      dispatchStartedAt: now().toISOString(),
      nextRetryAt: null,
      lastError: ''
    }, now().toISOString());
    await writeRun(projectId, run);
    return Object.freeze({
      projectId,
      runId,
      attemptId,
      handoffText: handoff.handoffText,
      workingDirectory: handoff.workingDirectory
    });
  });

  const recordDispatch = ({
    projectId,
    runId,
    attemptId,
    sessionDispatched,
    codexOpened,
    dispatchMode
  }) => withProjectSerial(projectId, async () => {
    let run = await readRun(projectId);
    if (!run || run.runId !== runId || run.dispatchAttemptId !== attemptId) {
      fail('DISPATCH_RECEIPT_STALE', '内置出图派发回执已经失效');
    }
    if (sessionDispatched === true && codexOpened === true && dispatchMode === 'codex-desktop-task') {
      return reconcileLocked(projectId, run);
    }
    await imagegenHandoffService.cancelCurrent({ projectId }).catch(() => {});
    run = await scheduleRetry(projectId, run, new Error('Codex 桌面会话未能自动接管'));
    const [handoff, preset] = await Promise.all([
      imagegenHandoffService.getStatus({ projectId }).catch(() => null),
      builtinBatchService.readPreset({ projectId }).catch(() => null)
    ]);
    return publicStatus(projectId, run, handoff, preset);
  });

  return Object.freeze({
    getStatus: ({ projectId }) => reconcile(projectId),
    start,
    continueRun,
    pause,
    cancel,
    listPendingActions,
    prepareDispatch,
    recordDispatch
  });
}
