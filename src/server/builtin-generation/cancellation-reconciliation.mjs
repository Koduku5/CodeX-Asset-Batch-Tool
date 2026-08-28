import {
  applyGenerationCancellationSummary,
  bindGenerationControl,
  runBoundGenerationControl
} from './generation-control-port.mjs';
import { safeSupervisorMessage } from './supervisor-policy.mjs';
import { createBuiltinGenerationRun, updateBuiltinGenerationRun } from './supervisor-state.mjs';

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
  markAttention,
  fail,
  writeRun,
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
    let activated;
    try {
    if (typeof builtinBatchService.activateSealedRebuildPreset !== 'function') {
      fail('REBUILD_SNAPSHOT_UNAVAILABLE', '自动重建封存配置激活服务不可用');
    }
    activated = await builtinBatchService.activateSealedRebuildPreset({
      projectId,
      pendingRunId: pendingConfig.pendingRunId,
      expectedBatchFingerprint: pendingConfig.batchFingerprint
    });
    if (!activated || activated.confirmedAt !== pendingConfig.confirmedAt) {
      fail('PRESET_REVISION_MISMATCH', '待重建批次配置已经变化');
    }
    } catch (error) {
      run = await markAttention(projectId, run, error);
      return publicStatus(projectId, run, handoff, preset);
    }
    const nextRun = createBuiltinGenerationRun({
      runId: pendingConfig.pendingRunId,
      mode: 'reclassify-selected',
      presetConfirmedAt: activated.confirmedAt,
      now: now().toISOString()
    });
    await writeRun(projectId, nextRun);
    return publicStatus(projectId, nextRun, handoff, activated);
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
    return activatePendingRebuild();
  }

  const task = activeClassificationTask(projectId);
  if (task) await pauseClassificationTask(task.taskId);

  const observedAt = now().toISOString();
  let control;
  let summary;
  try {
    control = await bindGenerationControl({
      resolveGenerationControl,
      projectId,
      run
    });
    summary = await runBoundGenerationControl({
      control,
      mode: 'cancel',
      startedAt: run.cancellation.startedAt,
      deadlineAt: run.cancellation.deadlineAt,
      observedAt
    });
  } catch (error) {
    const message = controlFailureMessage(error);
    run = updateBuiltinGenerationRun(run, {
      phase: 'attention-required',
      nextRetryAt: null,
      lastError: message,
      cancellation: {
        ...run.cancellation,
        state: 'blocked',
        completedAt: null,
        message
      },
      sessionTermination: {
        ...run.sessionTermination,
        state: 'blocked',
        executionId: control?.scope.executionId ?? run.sessionTermination.executionId,
        message
      }
    }, observedAt);
    await writeRun(projectId, run);
    await refreshHandoff();
    return publicStatus(projectId, run, handoff, preset);
  }

  run = applyGenerationCancellationSummary({
    run,
    summary,
    executionId: control.scope.executionId,
    observedAt
  });
  await writeRun(projectId, run);
  await refreshHandoff();

  if (run.projectIntegrityBlocked || run.cancellation.state !== 'completed') {
    return publicStatus(projectId, run, handoff, preset);
  }
  return activatePendingRebuild();
}
