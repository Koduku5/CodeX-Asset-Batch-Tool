import { RECOVERABLE_HANDOFF_REASONS } from './supervisor-policy.mjs';
import { createBuiltinGenerationRun } from './supervisor-state.mjs';

const projectTaskIsBusy = (error) => String(error?.code ?? '') === 'PROJECT_TASK_BUSY';

export async function reconcileBuiltinGenerationCancellation({
  projectId,
  initialRun,
  initialHandoff,
  preset,
  activeClassificationTask,
  pauseClassificationTask,
  now,
  pauseGenerationIfNeeded,
  imagegenHandoffService,
  save,
  publicStatus,
  builtinBatchService,
  markAttention,
  fail,
  writeRun,
  reconcileLocked
}) {
  let run = initialRun;
  let handoff = initialHandoff;
  const persist = async (changes) => {
    run = await save(changes);
  };
  const task = activeClassificationTask(projectId);
  if (task) await pauseClassificationTask(task.taskId);

  const startedAt = run.cancellation.startedAt ?? now().toISOString();
  const deadlineAt = run.cancellation.deadlineAt
    ?? new Date(Date.parse(startedAt) + 60_000).toISOString();
  const expired = now().getTime() >= Date.parse(deadlineAt);
  const cancellingPhase = run.postCancelIntent === 'rebuild'
    ? 'cancelling_rebuild'
    : 'cancelling';
  if (run.phase !== cancellingPhase || run.cancellation.state === 'requested') {
    await persist({
      phase: cancellingPhase,
      cancellation: {
        ...run.cancellation,
        state: 'draining',
        startedAt,
        deadlineAt,
        active: Number(handoff.counts?.active ?? 0),
        message: run.postCancelIntent === 'rebuild'
          ? '正在安全结束旧出图会话；收尾完成后将自动重新判断并从头建立新队列。'
          : '正在安全结束旧出图会话；已停止领取新项目。'
      },
      sessionTermination: {
        ...run.sessionTermination,
        state: 'draining',
        requestedAt: run.sessionTermination.requestedAt ?? startedAt,
        deadlineAt,
        activeClaims: Number(handoff.counts?.active ?? 0),
        message: '正在等待已领取项目完成落库或退出。'
      }
    });
  }

  try {
    await pauseGenerationIfNeeded(projectId, handoff);
    handoff = await imagegenHandoffService.getStatus({ projectId });
    if (Number(handoff.counts?.active ?? 0) > 0
      || RECOVERABLE_HANDOFF_REASONS.has(handoff.reasonCode)
      || ['USER_PAUSED', 'HANDOFF_PENDING'].includes(handoff.reasonCode)) {
      const recovery = await imagegenHandoffService.recoverCurrent({
        projectId,
        expireTransient: expired,
        preserveRetryable: !expired
      });
      if (recovery.recoveryBlocked) {
        const blocked = recovery.blocked ?? 1;
        await persist({
          phase: 'attention-required',
          projectIntegrityBlocked: recovery.projectIntegrityBlocked === true
            || run.projectIntegrityBlocked,
          lastError: recovery.message,
          persistenceRecovery: {
            ...run.persistenceRecovery,
            state: 'blocked',
            detected: Math.max(
              run.persistenceRecovery.detected,
              Number(handoff.counts?.active ?? 0),
              blocked
            ),
            recovered: recovery.recovered ?? run.persistenceRecovery.recovered,
            blocked,
            startedAt: run.persistenceRecovery.startedAt ?? startedAt,
            nextRetryAt: null,
            message: recovery.message
          },
          cancellation: {
            ...run.cancellation,
            state: 'blocked',
            active: Number(handoff.counts?.active ?? 0),
            recovered: recovery.recovered ?? run.cancellation.recovered,
            blocked,
            message: recovery.message
          },
          sessionTermination: {
            ...run.sessionTermination,
            state: 'blocked',
            executionId: recovery.executionId ?? run.sessionTermination.executionId,
            activeClaims: Number(handoff.counts?.active ?? 0),
            message: '检测到 claim、证据或正式输出身份冲突，旧会话写入已被安全阻止。'
          }
        });
        return publicStatus(projectId, run, handoff, preset);
      }
      if (recovery.recoveryPending && !expired) {
        await persist({
          phase: cancellingPhase,
          cancellation: {
            ...run.cancellation,
            state: 'draining',
            active: recovery.pending ?? Number(handoff.counts?.active ?? 0),
            recovered: recovery.recovered ?? run.cancellation.recovered,
            message: run.postCancelIntent === 'rebuild'
              ? '已停止领取新项目，正在等待图片与 Prompt 证据刷盘；完成后自动从头重建。'
              : '已停止领取新项目，正在等待图片与 Prompt 证据刷盘。'
          },
          sessionTermination: {
            ...run.sessionTermination,
            state: 'draining',
            executionId: recovery.executionId ?? run.sessionTermination.executionId,
            activeClaims: recovery.pending ?? Number(handoff.counts?.active ?? 0),
            message: '旧会话仍有已领取项目正在安全收尾。'
          }
        });
        return publicStatus(projectId, run, handoff, preset);
      }
      await persist({
        cancellation: {
          ...run.cancellation,
          recovered: run.cancellation.recovered + (recovery.completedDuringRecovery ?? 0),
          retryQueued: run.cancellation.retryQueued + (recovery.retryQueuedDuringRecovery ?? 0)
        },
        sessionTermination: recovery.executionIsolated === true
          ? {
              ...run.sessionTermination,
              state: 'isolated',
              executionId: recovery.executionId ?? run.sessionTermination.executionId,
              activeClaims: 0,
              message: '旧会话的执行租约和 claim 写入资格已撤销；迟到结果不能修改项目。'
            }
          : run.sessionTermination
      });
      handoff = await imagegenHandoffService.getStatus({ projectId });
    }
    if (Number(handoff.counts?.active ?? 0) > 0 && !expired) {
      await persist({ phase: cancellingPhase });
      return publicStatus(projectId, run, handoff, preset);
    }
    if (run.projectIntegrityBlocked) {
      const attention = await markAttention(
        projectId,
        run,
        new Error('检测到项目正式状态冲突；必须处理冲突后才能取消队列或自动重建')
      );
      return publicStatus(projectId, attention, handoff, preset);
    }
    if (handoff.queueEstablished && handoff.reasonCode !== 'QUEUE_CANCELLED') {
      await imagegenHandoffService.discardQueue({ projectId });
      handoff = await imagegenHandoffService.getStatus({ projectId });
    }
  } catch (error) {
    if (!projectTaskIsBusy(error)) throw error;
    await persist({ phase: cancellingPhase, nextRetryAt: null, lastError: '' });
    return publicStatus(projectId, run, handoff, preset);
  }

  const finishedAt = now().toISOString();
  const terminationState = expired || run.sessionTermination.state === 'isolated'
    ? 'isolated' : 'acknowledged';
  const postCancelIntent = run.postCancelIntent;
  await persist({
    phase: 'cancelled',
    nextRetryAt: null,
    lastError: '',
    cancellation: {
      ...run.cancellation,
      state: 'completed',
      completedAt: finishedAt,
      active: 0,
      message: postCancelIntent === 'rebuild'
        ? '旧队列已安全关闭，正在激活新的重建配置。'
        : '旧队列已安全关闭；已生成图片和历史版本均已保留。'
    },
    sessionTermination: {
      ...run.sessionTermination,
      state: terminationState,
      acknowledgedAt: terminationState === 'acknowledged' ? finishedAt : null,
      activeClaims: 0,
      message: terminationState === 'acknowledged'
        ? '旧会话已结束。'
        : '旧会话未及时响应，已撤销全部项目写入权限并安全隔离。'
    }
  });
  if (postCancelIntent !== 'rebuild') {
    return publicStatus(projectId, run, handoff, preset);
  }

  const pendingConfig = run.pendingRebuildConfig;
  if (!pendingConfig) {
    const attention = await markAttention(
      projectId,
      run,
      new Error('待重建批次配置不存在，旧队列已安全关闭')
    );
    return publicStatus(projectId, attention, handoff, preset);
  }
  if (run.projectIntegrityBlocked) {
    const attention = await markAttention(
      projectId,
      run,
      new Error('项目正式状态冲突阻止自动重建')
    );
    return publicStatus(projectId, attention, handoff, preset);
  }
  if (typeof builtinBatchService.activateSealedRebuildPreset !== 'function') {
    fail('REBUILD_SNAPSHOT_UNAVAILABLE', '自动重建封存配置激活服务不可用');
  }
  const activated = await builtinBatchService.activateSealedRebuildPreset({
    projectId,
    pendingRunId: pendingConfig.pendingRunId,
    expectedBatchFingerprint: pendingConfig.batchFingerprint
  });
  if (!activated || activated.confirmedAt !== pendingConfig.confirmedAt) {
    fail('PRESET_REVISION_MISMATCH', '待重建批次配置已经变化');
  }
  const nextRun = createBuiltinGenerationRun({
    runId: pendingConfig.pendingRunId,
    mode: 'reclassify-selected',
    presetConfirmedAt: activated.confirmedAt,
    now: now().toISOString()
  });
  await writeRun(projectId, nextRun);
  return reconcileLocked(projectId, nextRun);
}
