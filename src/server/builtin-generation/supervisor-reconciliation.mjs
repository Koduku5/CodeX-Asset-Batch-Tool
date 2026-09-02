import { builtinGenerationPublicStatus } from './public-status.mjs';
import {
  ATTENTION_HANDOFF_REASONS,
  isActiveTask,
  PERMANENT_ERROR_CODES,
  PREPARATION_REQUIRED_REASONS,
  RECOVERABLE_HANDOFF_REASONS,
  safeSupervisorMessage,
  TERMINAL_PHASES
} from './supervisor-policy.mjs';
import {
  nextRetryTime,
  updateBuiltinGenerationRun
} from './supervisor-state.mjs';
import { persistenceRecoveryDue } from './persistence-recovery.mjs';
import { reconcileBuiltinGenerationCancellation } from './cancellation-reconciliation.mjs';
import {
  applyGenerationPauseSummary,
  bindGenerationControl,
  runBoundGenerationControl
} from './generation-control-port.mjs';

const projectTaskIsBusy = (error) => String(error?.code ?? '') === 'PROJECT_TASK_BUSY';
const MAX_RECONCILE_RESTARTS = 8;

class ReconcileSnapshotChangedError extends Error {
  constructor(currentRun) {
    super('builtin generation run changed while reconciliation was in progress');
    this.code = 'RUN_RECONCILE_SNAPSHOT_CHANGED';
    this.currentRun = currentRun;
  }
}

export const createBuiltinGenerationReconciliationController = ({
  readRun,
  writeRun,
  withProjectSerial,
  withRunFileLock,
  withObservedRun,
  commitObservedRun,
  persistenceRecovery,
  builtinBatchService,
  projectIntegrityGate,
  imagegenHandoffService: controlledImagegenHandoffService,
  taskForRun,
  activeClassificationTask,
  startClassification,
  pauseClassificationTask,
  tryReuseClassification,
  abortClassificationReuse,
  now,
  random,
  retryBaseMs,
  retryMaxMs,
  handoffPendingMs,
  fail
}) => {
  const commitReconciledRun = async (projectId, observedRun, mutate) => {
    const result = await commitObservedRun(projectId, observedRun, mutate);
    if (!result.committed) throw new ReconcileSnapshotChangedError(result.run);
    return result.run;
  };
  const runObservedOperation = async (projectId, observedRun, operation) => {
    const result = await withObservedRun(projectId, observedRun, operation);
    if (!result.matched) throw new ReconcileSnapshotChangedError(result.run);
    return result.value;
  };

  const scheduleRetry = async (projectId, run, error) => {
    const attempt = run.recoveryAttempt + 1;
    const currentTime = now();
    return commitReconciledRun(projectId, run, (current) => updateBuiltinGenerationRun(current, {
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
      }, currentTime.toISOString()));
  };

  const markAttention = async (projectId, run, error) => {
    const observedAt = now().toISOString();
    return commitReconciledRun(projectId, run, (current) => updateBuiltinGenerationRun(current, {
        phase: 'attention-required',
        nextRetryAt: null,
        lastError: safeSupervisorMessage(error, '任务需要人工处理')
      }, observedAt));
  };

  const due = (run) => !run.nextRetryAt || Date.parse(run.nextRetryAt) <= now().getTime();
  const recoveryDue = (run) => persistenceRecoveryDue(run, now());
  const schedulePersistenceRecovery = persistenceRecovery.schedule;
  const resolveGenerationControl = controlledImagegenHandoffService.resolveGenerationControl;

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

  const reconcileObserved = async (projectId, initialRun = null) => {
    let run = initialRun ?? await readRun(projectId);
    const preset = await builtinBatchService.readPreset({ projectId });
    let handoff = await controlledImagegenHandoffService.getStatus({ projectId });
    if (!run) return publicStatus(projectId, null, handoff, preset);

    const save = async (changes) => {
      const observedAt = now().toISOString();
      run = await commitReconciledRun(
        projectId,
        run,
        (current) => updateBuiltinGenerationRun(current, changes, observedAt)
      );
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
      if (TERMINAL_PHASES.has(run.phase)) {
        return publicStatus(projectId, run, handoff, preset);
      }
      await abortClassificationReuse(projectId);
      const task = activeClassificationTask(projectId);
      if (task) await pauseClassificationTask(task.taskId);
      const observedAt = now().toISOString();
      const control = await bindGenerationControl({
        resolveGenerationControl,
        projectId,
        run
      });
      const summary = await runObservedOperation(
        projectId,
        run,
        () => runBoundGenerationControl({
          control,
          mode: 'pause',
          startedAt: null,
          deadlineAt: null,
          observedAt
        })
      );
      run = await commitReconciledRun(projectId, run, (current) => applyGenerationPauseSummary({
          run: current,
          summary,
          executionId: control.scope.executionId,
          observedAt
        }));
      handoff = await controlledImagegenHandoffService.getStatus({ projectId });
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
        imagegenHandoffService: controlledImagegenHandoffService,
        resolveGenerationControl,
        publicStatus,
        builtinBatchService,
        projectIntegrityGate,
        markAttention,
        fail,
        readRun,
        writeRun,
        withRunFileLock,
        withObservedRun,
        commitObservedRun,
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

    // A reclassification worker can finish its durable queue transaction and
    // then lose only its task receipt (for example, while its lease is being
    // released).  Retrying that run as a fresh classification asks the lazy
    // scope builder to expand an already closed finite scope.  The scope is
    // already authoritative at that point: prove the committed cache once and
    // return to dispatch instead of rebuilding or replacing generated items.
    const recoveringCommittedReclassification = run.mode === 'reclassify-selected'
      && run.classificationInvalidatedAt !== null
      && run.recoveryAttempt > 0;
    if ((run.mode === 'reuse-or-build' || recoveringCommittedReclassification)
      && !run.classificationTaskId
      && due(run)) {
      const reused = await tryReuseClassification(projectId, {
        jobKey: run.runId,
        startIfMissing: PREPARATION_REQUIRED_REASONS.has(handoff.reasonCode),
        runId: run.runId,
        expectedPresetConfirmedAt: run.presetConfirmedAt,
        runCreatedAt: run.createdAt
      });
      if (reused.pending) {
        await save({ phase: 'preparing', nextRetryAt: null, lastError: '' });
        return publicStatus(projectId, run, handoff, preset);
      }
      if (reused.reused) {
        handoff = await controlledImagegenHandoffService.getStatus({ projectId });
        if (recoveringCommittedReclassification && handoff.status === 'ready') {
          await save({
            phase: 'queue-ready',
            recoveryAttempt: 0,
            nextRetryAt: null,
            lastError: ''
          });
          return publicStatus(projectId, run, handoff, preset);
        }
      }
    }

    if (run.mode === 'reclassify-selected'
      && run.classificationInvalidatedAt !== null
      && run.classificationTaskId === null
      && run.phase === 'queue-ready'
      && run.recoveryAttempt === 0
      && run.nextRetryAt === null
      && run.lastError === ''
      && handoff.status === 'ready') {
      return publicStatus(projectId, run, handoff, preset);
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
      const control = await bindGenerationControl({
        resolveGenerationControl,
        projectId,
        run
      });
      await runObservedOperation(
        projectId,
        run,
        () => control.resumeGeneration()
      );
      handoff = await controlledImagegenHandoffService.getStatus({ projectId });
    }
    if (preparedByCurrentRun && handoff.reasonCode === 'ACTIVE_STATE_UNOWNED') {
      return waitForPersistenceRecovery();
    }
    if (preparedByCurrentRun && handoff.reasonCode === 'HANDOFF_PENDING') {
      const startedAt = run.dispatchStartedAt ? Date.parse(run.dispatchStartedAt) : null;
      const emptyDispatchReceipt = run.dispatchAttemptId === null || startedAt === null;
      if (emptyDispatchReceipt && typeof controlledImagegenHandoffService.releasePreparedManagedExecution === 'function'
        && typeof run.sessionTermination.executionId === 'string') {
        // A retry can lose only its dispatch receipt, leaving a lease that has
        // never claimed an item. Prove and release that exact empty lease so
        // the unchanged finite queue can be scheduled again.
        await controlledImagegenHandoffService.releasePreparedManagedExecution({
          projectId,
          executionId: run.sessionTermination.executionId
        });
        handoff = await controlledImagegenHandoffService.getStatus({ projectId });
        await save({
          phase: 'queue-ready',
          recoveryAttempt: 0,
          nextRetryAt: null,
          lastError: '',
          dispatchAttemptId: null,
          dispatchStartedAt: null
        });
        return publicStatus(projectId, run, handoff, preset);
      }
      const effectiveStartedAt = startedAt ?? now().getTime();
      if (now().getTime() - effectiveStartedAt >= handoffPendingMs) {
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
      await save({
        // A timed-out empty ImageGen handoff is a retryable dispatch failure,
        // not a completed finite batch.  Once its backoff expires, return to
        // queue-ready so the existing fixed scope can be dispatched again.
        phase: run.phase === 'recovering'
          ? 'queue-ready'
          : run.dispatchAttemptId !== null ? 'completed' : 'queue-ready',
        recoveryAttempt: 0, nextRetryAt: null, lastError: ''
      });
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
      const taskFailure = task.status === 'failed' && task.errorMessage
        ? Object.assign(new Error(task.errorMessage), {
            ...(task.errorCode ? { code: task.errorCode } : {})
          })
        : new Error('提示词分支任务中断，将从检查点自动恢复');
      run = await scheduleRetry(projectId, run, taskFailure);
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

  const reconcileLocked = async (projectId, initialRun = null) => {
    let observedRun = initialRun;
    for (let attempt = 0; attempt < MAX_RECONCILE_RESTARTS; attempt += 1) {
      try {
        return await reconcileObserved(projectId, observedRun);
      } catch (error) {
        if (error?.code !== 'RUN_RECONCILE_SNAPSHOT_CHANGED') throw error;
        observedRun = error.currentRun ?? await readRun(projectId);
      }
    }
    fail(
      'SUPERVISOR_STATE_BUSY',
      '内置出图状态在恢复期间持续变化；已停止旧快照写入，请重试。',
      { status: 503 }
    );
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
    if (code === 'GENERATION_CONTROL_FENCE_STALE') {
      const current = await readRun(projectId);
      const [handoff, preset] = await Promise.all([
        controlledImagegenHandoffService.getStatus({ projectId }).catch(() => null),
        builtinBatchService.readPreset({ projectId }).catch(() => null)
      ]);
      return publicStatus(projectId, current, handoff, preset);
    }
    let next;
    try {
      if (run.desiredState === 'paused') {
        const observedAt = now().toISOString();
        next = await commitReconciledRun(
          projectId,
          run,
          (current) => updateBuiltinGenerationRun(current, {
            phase: current.phase === 'paused' ? 'paused' : 'pausing',
            nextRetryAt: null,
            lastError: safeSupervisorMessage(error, '暂停控制需要安全检查'),
            persistenceRecovery: {
              ...current.persistenceRecovery,
              state: 'blocked',
              blocked: Math.max(1, current.persistenceRecovery.blocked),
              nextRetryAt: null,
              message: safeSupervisorMessage(error, '暂停控制未取得完整 execution 证明')
            }
          }, observedAt)
        );
      } else if (run.desiredState === 'cancelled') {
        next = await markAttention(projectId, run, error);
      } else {
        next = PERMANENT_ERROR_CODES.has(code)
          ? await markAttention(projectId, run, error)
          : await scheduleRetry(projectId, run, error);
      }
    } catch (commitError) {
      if (commitError?.code !== 'RUN_RECONCILE_SNAPSHOT_CHANGED') throw commitError;
      return reconcileLocked(projectId, commitError.currentRun);
    }
    const [handoff, preset] = await Promise.all([
      controlledImagegenHandoffService.getStatus({ projectId }).catch(() => null),
      builtinBatchService.readPreset({ projectId }).catch(() => null)
    ]);
    return publicStatus(projectId, next, handoff, preset);
  };

  return {
    scheduleRetry,
    schedulePersistenceRecovery,
    publicStatus,
    reconcileLocked,
    reconcile,
    recoverFromError
  };
};
