import { randomUUID } from 'node:crypto';

import { builtinGenerationPublicStatus } from './builtin-generation/public-status.mjs';
import {
  ATTENTION_HANDOFF_REASONS,
  CANCELLING_PHASES,
  isActiveTask,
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
import {
  createPersistenceRecoveryController,
  persistenceRecoveryDue
} from './builtin-generation/persistence-recovery.mjs';
import { createBuiltinGenerationSupervisorCommands } from './builtin-generation/supervisor-commands.mjs';
import { reconcileBuiltinGenerationCancellation } from './builtin-generation/cancellation-reconciliation.mjs';
import { createClassificationTaskCoordinator } from './builtin-generation/classification-task-coordinator.mjs';
import { createPendingRebuildConfig } from './builtin-generation/pending-rebuild-config-contract.mjs';
import {
  createUnavailableQuarantineActionResolver,
  validateQuarantineActionResolution
} from './builtin-generation/quarantine-action-resolver.mjs';
import { validateManagedClaimId } from './managed-codex-workspace/contracts.mjs';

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
  classificationService,
  quarantineActionResolver = createUnavailableQuarantineActionResolver(),
  taskRunner,
  acquirePipelineTask,
  releaseProjectExecution,
  now = () => new Date(),
  createUuid = randomUUID,
  random = Math.random,
  retryBaseMs = 5_000,
  retryMaxMs = 120_000,
  productionCoordinatorEnabled = false,
  // A newly submitted Codex desktop turn can spend several minutes loading
  // its project skill and starting the first ImageGen worker.  Reclaiming the
  // prepared execution after 30 seconds invalidates the ticket while that
  // legitimate turn is still booting and creates an endless redispatch loop.
  handoffPendingMs = 10 * 60_000
} = {}) {
  if (typeof resolveProjectRoot !== 'function' || typeof scanProjects !== 'function') {
    throw new TypeError('project resolution dependencies are required');
  }
  if (!builtinBatchService || !imagegenHandoffService || !classificationService || !taskRunner
    || typeof acquirePipelineTask !== 'function'
    || typeof releaseProjectExecution !== 'function') {
    throw new TypeError('builtin generation supervisor services are required');
  }
  if (!quarantineActionResolver
    || typeof quarantineActionResolver.recheckQuarantinedResult !== 'function'
    || typeof quarantineActionResolver.discardQuarantinedResult !== 'function') {
    throw new TypeError('quarantine action resolver has an invalid contract');
  }
  if (typeof productionCoordinatorEnabled !== 'boolean') {
    throw new TypeError('productionCoordinatorEnabled must be boolean');
  }
  if (productionCoordinatorEnabled
    && typeof imagegenHandoffService.createManagedImagegenExecution !== 'function') {
    throw new TypeError('production ImageGen coordinator requires managed execution handoff');
  }
  const blockLegacyControl = async () => fail(
    'LEGACY_IMAGEGEN_CONTROL_DISABLED',
    '普通出图控制已由生产 coordinator ports 接管；旧 nonce-only 控制与恢复入口已安全阻断'
  );
  const controlledImagegenHandoffService = productionCoordinatorEnabled
    ? Object.freeze({
        ...imagegenHandoffService,
        pauseCurrent: blockLegacyControl,
        resumeCurrent: blockLegacyControl,
        cancelCurrent: blockLegacyControl,
        recoverCurrent: blockLegacyControl,
        abandonRecovery: blockLegacyControl,
        discardQueue: blockLegacyControl
      })
    : imagegenHandoffService;
  const withProjectSerial = createProjectSerialExecutor();
  const { readRun, writeRun } = createBuiltinGenerationSupervisorStore({
    resolveProjectRoot,
    fail
  });
  const persistenceRecovery = createPersistenceRecoveryController({
    readRun, writeRun, withProjectSerial,
    imagegenHandoffService: controlledImagegenHandoffService,
    now
  });

  const {
    tasksFor, taskForRun, activeClassificationTask, startClassification,
    pauseClassificationTask,
    tryReuseClassification, abortClassificationReuse, shutdown: shutdownClassificationTasks
  } = createClassificationTaskCoordinator({
    classificationService,
    hasActiveProjectTask: (projectId) => taskRunner.hasActiveTask(projectId),
    builtinBatchService,
    acquirePipelineTask,
    releaseProjectExecution,
    fail,
    createTaskId: createUuid,
    now
  });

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
  const recoveryDue = (run) => persistenceRecoveryDue(run, now());
  const schedulePersistenceRecovery = persistenceRecovery.schedule;

  const pauseGenerationIfNeeded = async (projectId, handoff) => {
    if (handoff.reasonCode === 'USER_PAUSED') return;
    if (handoff.status === 'active'
      || Number(handoff.counts?.active ?? 0) > 0
      || handoff.reasonCode === 'HANDOFF_PENDING') {
      await controlledImagegenHandoffService.pauseCurrent({ projectId });
    } else if (handoff.reasonCode === 'ACTIVE_STATE_UNOWNED') {
      await controlledImagegenHandoffService.pauseCurrent({ projectId });
    }
  };

  const publicStatus = (projectId, run, handoff, preset) => builtinGenerationPublicStatus({
    projectId, run, handoff, preset
  });

  const reconcileLocked = async (projectId, initialRun = null) => {
    let run = initialRun ?? await readRun(projectId);
    const preset = await builtinBatchService.readPreset({ projectId });
    let handoff = await controlledImagegenHandoffService.getStatus({ projectId });
    if (!run) return publicStatus(projectId, null, handoff, preset);

    const save = async (changes) => {
      run = updateBuiltinGenerationRun(run, changes, now().toISOString());
      await writeRun(projectId, run);
      return run;
    };

    const waitForPersistenceRecovery = async ({ publicPhase = 'recovering-output' } = {}) => {
      const active = Math.max(1, Number(handoff.counts?.active ?? 0));
      if (run.persistenceRecovery.state === 'blocked') {
        await save({
          phase: 'attention-required',
          lastError: run.persistenceRecovery.message || '未落库图片自动恢复被安全校验阻止'
        });
        return publicStatus(projectId, run, handoff, preset);
      }
      if (recoveryDue(run)) {
        await save({
          phase: publicPhase,
          persistenceRecovery: {
            ...run.persistenceRecovery,
            state: 'pending',
            detected: active,
            startedAt: run.persistenceRecovery.startedAt ?? now().toISOString(),
            message: `检测到 ${active} 张已生成但未落库的图片，正在自动恢复。`
          }
        });
        schedulePersistenceRecovery(projectId);
      } else if (run.phase !== publicPhase) {
        await save({ phase: publicPhase });
      }
      return publicStatus(projectId, run, handoff, preset);
    };

    if (run.desiredState === 'paused') {
      await abortClassificationReuse(projectId);
      if (handoff.reasonCode === 'ACTIVE_STATE_UNOWNED') {
        return waitForPersistenceRecovery({ publicPhase: 'pausing' });
      }
      const task = activeClassificationTask(projectId);
      if (task) await pauseClassificationTask(task.taskId);
      await pauseGenerationIfNeeded(projectId, handoff);
      handoff = await controlledImagegenHandoffService.getStatus({ projectId });
      await save({ phase: Number(handoff.counts?.active ?? 0) > 0 ? 'pausing' : 'paused' });
      return publicStatus(projectId, run, handoff, preset);
    }

    if (run.desiredState === 'cancelled') {
      await abortClassificationReuse(projectId);
      return reconcileBuiltinGenerationCancellation({
        projectId,
        initialRun: run,
        initialHandoff: handoff,
        preset,
        activeClassificationTask,
        pauseClassificationTask,
        now,
        pauseGenerationIfNeeded,
        imagegenHandoffService: controlledImagegenHandoffService,
        save,
        publicStatus,
        builtinBatchService,
        markAttention,
        fail,
        writeRun,
        reconcileLocked
      });
    }

    if (run.mode === 'reuse-or-build'
      && (run.phase === 'waiting-safe-stop'
        || (PREPARATION_REQUIRED_REASONS.has(handoff.reasonCode)
          && Number(handoff.counts?.active ?? 0) > 0))) {
      if (Number(handoff.counts?.active ?? 0) > 0) {
        await pauseGenerationIfNeeded(projectId, handoff);
        await save({ phase: 'waiting-safe-stop' });
        return publicStatus(projectId, run, await controlledImagegenHandoffService.getStatus({ projectId }), preset);
      }
      if (RECOVERABLE_HANDOFF_REASONS.has(handoff.reasonCode) || handoff.reasonCode === 'USER_PAUSED') {
        await controlledImagegenHandoffService.cancelCurrent({ projectId });
        handoff = await controlledImagegenHandoffService.getStatus({ projectId });
      }
      await save({ phase: 'preparing' });
    }

    if (run.mode === 'reclassify-selected' && run.classificationInvalidatedAt === null) {
      const activeTask = activeClassificationTask(projectId);
      if (activeTask) {
        await pauseClassificationTask(activeTask.taskId);
        await save({ phase: 'waiting-safe-stop' });
        return publicStatus(projectId, run, handoff, preset);
      }
      if (handoff.status === 'active' || Number(handoff.counts?.active ?? 0) > 0) {
        await pauseGenerationIfNeeded(projectId, handoff);
        await save({ phase: 'waiting-safe-stop' });
        return publicStatus(projectId, run, await controlledImagegenHandoffService.getStatus({ projectId }), preset);
      }
      if (RECOVERABLE_HANDOFF_REASONS.has(handoff.reasonCode) || handoff.reasonCode === 'USER_PAUSED') {
        await controlledImagegenHandoffService.cancelCurrent({ projectId });
      }
      await builtinBatchService.invalidateClassificationCache({ projectId });
      await save({
        phase: 'preparing',
        classificationInvalidatedAt: now().toISOString(),
        classificationTaskId: null,
        nextRetryAt: null,
        lastError: ''
      });
      handoff = await controlledImagegenHandoffService.getStatus({ projectId });
    }

    if (run.mode === 'reuse-or-build'
      && !run.classificationTaskId
      && due(run)) {
      const reused = await tryReuseClassification(projectId, {
        jobKey: run.runId,
        startIfMissing: PREPARATION_REQUIRED_REASONS.has(handoff.reasonCode)
      });
      if (reused.pending) {
        await save({ phase: 'preparing', nextRetryAt: null, lastError: '' });
        return publicStatus(projectId, run, handoff, preset);
      }
      if (reused.reused) handoff = await controlledImagegenHandoffService.getStatus({ projectId });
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
      await controlledImagegenHandoffService.resumeCurrent({ projectId });
      handoff = await controlledImagegenHandoffService.getStatus({ projectId });
    }
    if (preparedByCurrentRun && handoff.reasonCode === 'ACTIVE_STATE_UNOWNED') {
      return waitForPersistenceRecovery();
    }
    if (preparedByCurrentRun && handoff.reasonCode === 'HANDOFF_PENDING') {
      const startedAt = run.dispatchStartedAt ? Date.parse(run.dispatchStartedAt) : now().getTime();
      if (now().getTime() - startedAt >= handoffPendingMs) {
        await controlledImagegenHandoffService.cancelCurrent({ projectId });
        run = await scheduleRetry(projectId, run, new Error('Codex 会话未在接管窗口内领取任务'));
      } else {
        await save({ phase: 'dispatching' });
      }
      return publicStatus(projectId, run, await controlledImagegenHandoffService.getStatus({ projectId }), preset);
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
      started = await startClassification(projectId, {
        runId: run.runId,
        expectedPresetConfirmedAt: run.presetConfirmedAt,
        runCreatedAt: run.createdAt
      });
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
      controlledImagegenHandoffService.getStatus({ projectId }).catch(() => null),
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
    const existingRun = await readRun(projectId);
    const existingIsActive = Boolean(existingRun && !TERMINAL_PHASES.has(existingRun.phase));
    if (existingRun?.projectIntegrityBlocked) {
      fail('PROJECT_INTEGRITY_BLOCKED', '项目正式状态冲突尚未解决，禁止开始或重建批次');
    }
    if (existingIsActive && (existingRun?.desiredState === 'cancelled'
      || CANCELLING_PHASES.has(existingRun?.phase))) {
      fail('RUN_ALREADY_CANCELLING', '旧任务正在安全收尾，不能重复登记取消或 rebuild');
    }
    if (existingIsActive && mode === 'reclassify-selected') {
      const pending = typeof builtinBatchService.readPendingPreset === 'function'
        ? await builtinBatchService.readPendingPreset({ projectId })
        : await builtinBatchService.readPreset({ projectId });
      if (!pending || pending.confirmedAt !== expectedPresetConfirmedAt) {
        fail('PRESET_REVISION_MISMATCH', '待重建批次配置已变化，未替换旧队列');
      }
      const pendingRunId = makeRunId(createUuid());
      if (typeof builtinBatchService.sealPendingRebuildPreset !== 'function'
        || typeof builtinBatchService.freezeSealedRebuildCandidates !== 'function') {
        fail('REBUILD_SNAPSHOT_UNAVAILABLE', '自动重建冻结服务不可用');
      }
      const sealed = await builtinBatchService.sealPendingRebuildPreset({
        projectId,
        pendingRunId,
        expectedConfirmedAt: expectedPresetConfirmedAt
      });
      const frozenCandidates = await builtinBatchService.freezeSealedRebuildCandidates({
        projectId,
        pendingRunId,
        expectedBatchFingerprint: sealed.configBasis.batchFingerprint
      });
      const pendingRebuildConfig = createPendingRebuildConfig({
        ...sealed.configBasis,
        candidateFingerprint: frozenCandidates.candidateFingerprint
      });
      const requestedAt = existingRun.cancellation.startedAt ?? now().toISOString();
      const deadlineAt = existingRun.cancellation.deadlineAt
        ?? new Date(Date.parse(requestedAt) + 60_000).toISOString();
      let drainingRun = updateBuiltinGenerationRun(existingRun, {
        desiredState: 'cancelled',
        phase: 'cancelling_rebuild',
        postCancelIntent: 'rebuild',
        pendingRebuildConfig,
        nextRetryAt: null,
        cancellation: {
          ...existingRun.cancellation,
          state: 'requested',
          startedAt: requestedAt,
          deadlineAt,
          completedAt: null,
          message: '已停止领取新项目；最多用 1 分钟保存已生成图片，完成后自动从头重建。'
        },
        sessionTermination: {
          ...existingRun.sessionTermination,
          state: 'stop_requested',
          requestedAt,
          deadlineAt,
          acknowledgedAt: null,
          message: '已请求旧出图会话停止领取并安全退出。'
        }
      }, now().toISOString());
      await writeRun(projectId, drainingRun);
      try {
        return await reconcileLocked(projectId, drainingRun);
      } catch (error) {
        return recoverFromError(projectId, drainingRun, error);
      }
    }
    if (existingIsActive) {
      fail('RUN_ALREADY_ACTIVE', '当前批次仍在运行；请先暂停、取消，或选择从头重建');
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

  const { continueRun, abandonRecovery, pause, cancel, cancelPendingRebuild } =
    createBuiltinGenerationSupervisorCommands({
      withProjectSerial, readRun, writeRun, builtinBatchService,
      imagegenHandoffService: controlledImagegenHandoffService,
      reconcileLocked, publicStatus, schedulePersistenceRecovery, now, createUuid, fail
    });

  const listPendingActions = async ({ consumer = 'legacy' } = {}) => {
    if (!['legacy', 'app-server-sidecar'].includes(consumer)) {
      throw new TypeError('pending action consumer is invalid');
    }
    if (productionCoordinatorEnabled && consumer !== 'app-server-sidecar') {
      return Object.freeze([]);
    }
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
    if (productionCoordinatorEnabled) {
      fail(
        'LEGACY_IMAGEGEN_DISPATCH_DISABLED',
        '普通出图已由 App Server sidecar 接管，旧桌面派发入口不可回退'
      );
    }
    let run = await readRun(projectId);
    if (!run || run.runId !== runId || run.desiredState !== 'running') {
      fail('DISPATCH_RUN_STALE', '内置出图派发任务已经变化');
    }
    const status = await reconcileLocked(projectId, run);
    run = await readRun(projectId);
    if (status.phase !== 'queue-ready') fail('DISPATCH_NOT_READY', status.message);
    const handoff = await controlledImagegenHandoffService.createNativeBridgeHandoff({ projectId });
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

  const prepareManagedDispatch = ({ projectId, runId }) => withProjectSerial(
    projectId,
    async () => {
      if (!productionCoordinatorEnabled) {
        fail('MANAGED_IMAGEGEN_DISPATCH_DISABLED', 'App Server sidecar 尚未启用');
      }
      let run = await readRun(projectId);
      if (!run || run.runId !== runId || run.desiredState !== 'running') {
        fail('DISPATCH_RUN_STALE', '内置出图派发任务已经变化');
      }
      const status = await reconcileLocked(projectId, run);
      run = await readRun(projectId);
      if (status.phase !== 'queue-ready') fail('DISPATCH_NOT_READY', status.message);
      let execution = null;
      try {
        execution = await controlledImagegenHandoffService
          .createManagedImagegenExecution({ projectId });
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
          ...execution,
          runId,
          attemptId
        });
      } catch (error) {
        if (!execution?.executionLease) throw error;
        try {
          const released = await releaseProjectExecution(execution.executionLease);
          if (released !== true && released !== false) {
            throw new Error('managed generation execution lease changed before rollback');
          }
        } catch (releaseError) {
          const blocked = new BuiltinGenerationSupervisorError(
            'MANAGED_EXECUTION_RELEASE_FAILED',
            '托管出图登记失败，且项目执行租约尚未安全释放；已保留等待恢复',
            { status: 503, cause: error }
          );
          blocked.protectedRecovery = true;
          blocked.executionId = execution.executionId;
          blocked.releaseError = safeSupervisorMessage(releaseError);
          throw blocked;
        }
        throw error;
      }
    }
  );

  const recordDispatch = ({
    projectId,
    runId,
    attemptId,
    sessionDispatched,
    codexOpened,
    dispatchMode
  }) => withProjectSerial(projectId, async () => {
    if (productionCoordinatorEnabled) {
      fail(
        'LEGACY_IMAGEGEN_DISPATCH_RECEIPT_DISABLED',
        '普通出图已由 App Server sidecar 接管，旧桌面派发回执不得修改生产执行'
      );
    }
    let run = await readRun(projectId);
    if (!run || run.runId !== runId || run.dispatchAttemptId !== attemptId) {
      fail('DISPATCH_RECEIPT_STALE', '内置出图派发回执已经失效');
    }
    if (sessionDispatched === true && codexOpened === true && dispatchMode === 'codex-desktop-task') {
      return reconcileLocked(projectId, run);
    }
    await controlledImagegenHandoffService.cancelCurrent({ projectId }).catch(() => {});
    run = await scheduleRetry(projectId, run, new Error('Codex 桌面会话未能自动接管'));
    const [handoff, preset] = await Promise.all([
      controlledImagegenHandoffService.getStatus({ projectId }).catch(() => null),
      builtinBatchService.readPreset({ projectId }).catch(() => null)
    ]);
    return publicStatus(projectId, run, handoff, preset);
  });

  const withGalleryCreationAdmission = (projectId, operation) => {
    if (typeof operation !== 'function') throw new TypeError('Gallery creation operation is required');
    return withProjectSerial(projectId, async () => {
      const run = await readRun(projectId);
      if (run?.projectIntegrityBlocked) {
        fail('PROJECT_INTEGRITY_BLOCKED', '项目正式状态冲突尚未解决，不能创建新的图库任务');
      }
      if (CANCELLING_PHASES.has(run?.phase)
        || (run?.desiredState === 'cancelled' && !TERMINAL_PHASES.has(run?.phase))) {
        fail(
          'GALLERY_CREATION_DURING_SAFE_DRAIN',
          '当前普通出图正在安全收尾，请在收尾完成后重试。'
        );
      }
      return operation();
    });
  };

  const quarantineActionLocked = async ({ projectId, claimId, action, requeue = null }) => {
    let exactClaimId;
    try {
      exactClaimId = validateManagedClaimId(claimId);
    } catch {
      fail('INVALID_QUARANTINE_ACTION', '隔离结果 claimId 无效', { status: 400 });
    }
    const run = await readRun(projectId);
    if (!run) fail('QUARANTINED_RESULT_NOT_FOUND', '项目没有可处理的隔离结果', { status: 404 });
    const quarantinedResult = run.quarantinedResults.find(
      (entry) => entry.claimId === exactClaimId
    );
    if (!quarantinedResult) {
      fail('QUARANTINED_RESULT_NOT_FOUND', '指定的隔离结果不存在或已经处理', { status: 404 });
    }
    if (!quarantinedResult.availableActions.includes(action)) {
      fail('QUARANTINE_ACTION_NOT_ALLOWED', '该隔离结果不允许执行此操作');
    }
    const input = Object.freeze({
      projectId,
      claimId: exactClaimId,
      expectedRunId: run.runId,
      expectedRunUpdatedAt: run.updatedAt,
      quarantinedResult,
      ...(action === 'discard_quarantined_result' ? { requeue } : {})
    });
    const rawResolution = action === 'recheck_quarantined_result'
      ? await quarantineActionResolver.recheckQuarantinedResult(input)
      : await quarantineActionResolver.discardQuarantinedResult(input);
    const resolution = validateQuarantineActionResolution(rawResolution, {
      action,
      claimId: exactClaimId,
      requeue,
      expectedQuarantinedResults: run.quarantinedResults
    });
    const next = updateBuiltinGenerationRun(run, {
      quarantinedResults: resolution.quarantinedResults,
      blockedCount: resolution.quarantinedResults.length,
      projectIntegrityBlocked: resolution.projectIntegrityBlocked,
      phase: resolution.terminalPhase,
      lastError: ''
    }, now().toISOString());
    await writeRun(projectId, next);
    const [handoff, preset] = await Promise.all([
      controlledImagegenHandoffService.getStatus({ projectId }),
      builtinBatchService.readPreset({ projectId })
    ]);
    return publicStatus(projectId, next, handoff, preset);
  };

  const recheckQuarantinedResult = ({ projectId, claimId }) => withProjectSerial(
    projectId,
    () => quarantineActionLocked({
      projectId,
      claimId,
      action: 'recheck_quarantined_result'
    })
  );

  const discardQuarantinedResult = async ({ projectId, claimId, requeue, confirmed }) => {
    if (typeof requeue !== 'boolean') {
      fail('INVALID_QUARANTINE_ACTION', '放弃隔离结果必须明确是否重新生成', { status: 400 });
    }
    if (confirmed !== true) {
      fail('QUARANTINE_DISCARD_CONFIRMATION_REQUIRED', '放弃隔离结果需要二次确认', {
        status: 400
      });
    }
    return withProjectSerial(projectId, () => quarantineActionLocked({
      projectId,
      claimId,
      action: 'discard_quarantined_result',
      requeue
    }));
  };

  const withDestructiveProjectAdmission = (projectId, operation, {
    activeCode,
    activeMessage,
    integrityMessage,
    quarantineMessage
  }) => {
    if (typeof operation !== 'function') throw new TypeError('Project mutation operation is required');
    return withProjectSerial(projectId, async () => {
      const run = await readRun(projectId);
      if (run?.projectIntegrityBlocked) {
        fail('PROJECT_INTEGRITY_BLOCKED', integrityMessage);
      }
      if (Number(run?.blockedCount ?? 0) > 0
        || (Array.isArray(run?.quarantinedResults) && run.quarantinedResults.length > 0)) {
        fail('QUARANTINED_RESULTS_UNRESOLVED', quarantineMessage);
      }
      if (run && !TERMINAL_PHASES.has(run.phase)) {
        fail(activeCode, activeMessage);
      }
      return operation();
    });
  };

  const withExternalAssetRegistrationAdmission = (projectId, operation) => (
    withDestructiveProjectAdmission(projectId, operation, {
      activeCode: 'EXTERNAL_ASSET_REGISTRATION_BLOCKED_BY_GENERATION',
      activeMessage: '当前普通出图尚未完全结束，不能注册或替换外部资产表',
      integrityMessage: '项目正式状态冲突尚未解决，不能注册或替换外部资产表',
      quarantineMessage: '仍有未处理的隔离结果，不能注册或替换外部资产表'
    })
  );

  const withProjectDeletionAdmission = (projectId, operation) => (
    withDestructiveProjectAdmission(projectId, operation, {
      activeCode: 'PROJECT_DELETE_BLOCKED_BY_GENERATION',
      activeMessage: '当前普通出图尚未完全结束，不能删除项目',
      integrityMessage: '项目正式状态冲突尚未解决，不能删除项目',
      quarantineMessage: '仍有未处理的隔离结果，不能删除项目'
    })
  );

  return Object.freeze({
    getStatus: ({ projectId }) => reconcile(projectId),
    start,
    continueRun,
    abandonRecovery,
    pause,
    cancel,
    cancelPendingRebuild,
    listPendingActions,
    prepareDispatch,
    prepareManagedDispatch,
    recordDispatch,
    recheckQuarantinedResult,
    discardQuarantinedResult,
    withGalleryCreationAdmission,
    withExternalAssetRegistrationAdmission,
    withProjectDeletionAdmission,
    shutdown: shutdownClassificationTasks
  });
}
