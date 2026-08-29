import {
  applyGenerationCancellationSummary,
  bindGenerationControl,
  runBoundGenerationControl
} from './generation-control-port.mjs';
import { safeSupervisorMessage } from './supervisor-policy.mjs';
import {
  createBuiltinGenerationRun,
  nextBuiltinGenerationControlRevision,
  updateBuiltinGenerationRun
} from './supervisor-state.mjs';

const controlFailureMessage = (error) => safeSupervisorMessage(
  error,
  '普通出图安全收尾未能取得旧 execution 的完整控制证明'
);

export async function reconcileBuiltinGenerationCancellation({
  projectId,
  initialRun,
  initialHandoff,
  preset,
  activeClassificationTask,
  pauseClassificationTask,
  now,
  imagegenHandoffService,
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
}) {
  let run = initialRun;
  let handoff = initialHandoff;

  const refreshHandoff = async () => {
    handoff = await imagegenHandoffService.getStatus({ projectId }).catch(() => handoff);
  };

  const activatePendingRebuild = async () => {
    if (run.postCancelIntent !== 'rebuild') {
      return publicStatus(projectId, run, handoff, preset);
    }
    const pendingConfig = run.pendingRebuildConfig;
    if (!pendingConfig) {
      run = await markAttention(
        projectId,
        run,
        new Error('待重建批次配置不存在，旧 execution 已安全关闭')
      );
      return publicStatus(projectId, run, handoff, preset);
    }
    if (run.projectIntegrityBlocked) {
      run = await markAttention(projectId, run, new Error('项目正式状态冲突阻止自动重建'));
      return publicStatus(projectId, run, handoff, preset);
    }
    if (projectIntegrityGate !== null
      && await projectIntegrityGate.readProjectGate({ projectId })) {
      run = await withRunFileLock(projectId, async () => {
        const current = await readRun(projectId);
        if (!current || current.runId !== run.runId) return current;
        const next = updateBuiltinGenerationRun(current, {
          phase: 'attention-required',
          projectIntegrityBlocked: true,
          nextRetryAt: null,
          lastError: '项目正式状态冲突阻止自动重建'
        }, now().toISOString());
        await writeRun(projectId, next);
        return next;
      });
      return publicStatus(projectId, run, handoff, preset);
    }
    let activated;
    try {
    if (typeof builtinBatchService.activateSealedRebuildPreset !== 'function') {
      fail('REBUILD_SNAPSHOT_UNAVAILABLE', '自动重建封存配置激活服务不可用');
    }
    const activate = () => builtinBatchService.activateSealedRebuildPreset({
      projectId,
      pendingRunId: pendingConfig.pendingRunId,
      expectedBatchFingerprint: pendingConfig.batchFingerprint
    });
    activated = projectIntegrityGate === null
      ? await activate()
      : await projectIntegrityGate.withProjectIntegrityClear({ projectId }, activate);
    if (!activated || activated.confirmedAt !== pendingConfig.confirmedAt) {
      fail('PRESET_REVISION_MISMATCH', '待重建批次配置已经变化');
    }
    } catch (error) {
      run = await withRunFileLock(projectId, async () => {
        const current = await readRun(projectId);
        if (!current || current.runId !== run.runId
          || current.postCancelIntent !== 'rebuild') return current;
        const next = updateBuiltinGenerationRun(current, {
          phase: 'attention-required',
          nextRetryAt: null,
          lastError: safeSupervisorMessage(error, '自动重建激活失败')
        }, now().toISOString());
        await writeRun(projectId, next);
        return next;
      });
      return publicStatus(projectId, run, handoff, preset);
    }
    const activationCommit = await withRunFileLock(projectId, async () => {
      const latest = await readRun(projectId);
      if (latest?.runId !== run.runId
        || latest.postCancelIntent !== 'rebuild'
        || latest.cancellation.state !== 'completed'
        || latest.pendingRebuildConfig?.pendingRunId !== pendingConfig.pendingRunId
        || latest.pendingRebuildConfig?.batchFingerprint !== pendingConfig.batchFingerprint) {
        return { committed: false, run: latest };
      }
      if (projectIntegrityGate !== null
        && await projectIntegrityGate.readProjectGate({ projectId })) {
        const blocked = updateBuiltinGenerationRun(latest, {
          phase: 'attention-required',
          projectIntegrityBlocked: true,
          nextRetryAt: null,
          lastError: '项目正式状态冲突阻止自动重建'
        }, now().toISOString());
        await writeRun(projectId, blocked);
        return { committed: false, run: blocked };
      }
      const nextRun = createBuiltinGenerationRun({
        runId: pendingConfig.pendingRunId,
        mode: 'reclassify-selected',
        presetConfirmedAt: activated.confirmedAt,
        now: now().toISOString(),
        controlRevision: nextBuiltinGenerationControlRevision(latest)
      });
      await writeRun(projectId, nextRun);
      return { committed: true, run: nextRun };
    });
    return publicStatus(projectId, activationCommit.run, handoff, activated);
  };

  if (run.projectIntegrityBlocked) {
    if (run.phase !== 'attention-required') {
      run = await markAttention(
        projectId,
        run,
        new Error('检测到项目正式状态冲突；固定 deadline 不会绕过该阻断')
      );
    }
    return publicStatus(projectId, run, handoff, preset);
  }
  if (run.phase === 'cancelled' || run.cancellation.state === 'completed') {
    if (run.pendingRebuildPreparation) {
      return publicStatus(projectId, run, handoff, preset);
    }
    return activatePendingRebuild();
  }

  const task = activeClassificationTask(projectId);
  if (task) await pauseClassificationTask(task.taskId);

  const observedAt = now().toISOString();
  let control;
  let summary;
  const rebuildPreparationError = run.pendingRebuildPreparation
    && run.phase === 'attention-required'
    ? run.lastError
    : '';
  try {
    control = await bindGenerationControl({
      resolveGenerationControl,
      projectId,
      run
    });
    const controlled = await withObservedRun(projectId, run, () => (
      runBoundGenerationControl({
        control,
        mode: 'cancel',
        startedAt: run.cancellation.startedAt,
        deadlineAt: run.cancellation.deadlineAt,
        observedAt
      })
    ));
    if (!controlled.matched) return reconcileLocked(projectId, controlled.run);
    summary = controlled.value;
  } catch (error) {
    if (error?.code === 'GENERATION_CONTROL_FENCE_STALE') {
      run = await readRun(projectId);
      await refreshHandoff();
      return publicStatus(projectId, run, handoff, preset);
    }
    const message = controlFailureMessage(error);
    const failed = await commitObservedRun(projectId, run, (current) => (
      updateBuiltinGenerationRun(current, {
        phase: 'attention-required',
        nextRetryAt: null,
        lastError: message,
        cancellation: {
          ...current.cancellation,
          state: 'blocked',
          completedAt: null,
          message
        },
        sessionTermination: {
          ...current.sessionTermination,
          state: 'blocked',
          executionId: control?.scope.executionId ?? current.sessionTermination.executionId,
          message
        }
      }, observedAt)
    ));
    if (!failed.committed) return reconcileLocked(projectId, failed.run);
    run = failed.run;
    await refreshHandoff();
    return publicStatus(projectId, run, handoff, preset);
  }

  const completed = await commitObservedRun(projectId, run, (latest) => {
    let next = applyGenerationCancellationSummary({
      run: latest,
      summary,
      executionId: control.scope.executionId,
      observedAt
    });
    if (rebuildPreparationError && latest.pendingRebuildPreparation) {
      next = updateBuiltinGenerationRun(next, {
        phase: 'attention-required',
        lastError: rebuildPreparationError
      }, observedAt);
    }
    return next;
  });
  if (!completed.committed) return reconcileLocked(projectId, completed.run);
  run = completed.run;
  await refreshHandoff();

  if (run.projectIntegrityBlocked || run.cancellation.state !== 'completed') {
    return publicStatus(projectId, run, handoff, preset);
  }
  if (run.pendingRebuildPreparation) {
    return publicStatus(projectId, run, handoff, preset);
  }
  return activatePendingRebuild();
}
