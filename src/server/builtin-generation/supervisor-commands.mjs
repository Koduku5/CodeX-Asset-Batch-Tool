import { CANCELLING_PHASES, TERMINAL_PHASES } from './supervisor-policy.mjs';
import {
  createBuiltinGenerationRun,
  makeRunId,
  updateBuiltinGenerationRun
} from './supervisor-state.mjs';

export function createBuiltinGenerationSupervisorCommands({
  withProjectSerial,
  readRun,
  writeRun,
  builtinBatchService,
  imagegenHandoffService,
  reconcileLocked,
  publicStatus,
  schedulePersistenceRecovery,
  now,
  createUuid,
  fail
}) {
  const beginCancellation = (run, { postCancelIntent = run.postCancelIntent } = {}) => {
    const requestedAt = run.cancellation.startedAt ?? now().toISOString();
    const deadlineAt = run.cancellation.deadlineAt
      ?? new Date(Date.parse(requestedAt) + 60_000).toISOString();
    return updateBuiltinGenerationRun(run, {
      desiredState: 'cancelled',
      phase: postCancelIntent === 'rebuild' ? 'cancelling_rebuild' : 'cancelling',
      postCancelIntent,
      pendingRebuildConfig: postCancelIntent === 'rebuild'
        ? run.pendingRebuildConfig
        : null,
      nextRetryAt: null,
      cancellation: {
        ...run.cancellation,
        state: 'requested',
        startedAt: requestedAt,
        deadlineAt,
        completedAt: null,
        message: postCancelIntent === 'rebuild'
          ? '已停止领取新项目；最多用 1 分钟保存已生成图片，完成后自动从头重建。'
          : '已停止领取新项目；最多用 1 分钟保存已生成但未落库的图片。'
      },
      sessionTermination: {
        ...run.sessionTermination,
        state: 'stop_requested',
        requestedAt,
        deadlineAt,
        acknowledgedAt: null,
        message: '已请求旧出图会话停止领取并安全退出。'
      }
    }, now().toISOString());
  };

  const continueRun = ({ projectId }) => withProjectSerial(projectId, async () => {
    let run = await readRun(projectId);
    if (run?.projectIntegrityBlocked) {
      fail('PROJECT_INTEGRITY_BLOCKED', '项目正式状态冲突尚未解决，禁止继续批次');
    }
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
        runId: makeRunId(createUuid()), mode: 'reuse-or-build',
        presetConfirmedAt: preset.confirmedAt, now: timestamp
      });
    } else if (TERMINAL_PHASES.has(run.phase) || CANCELLING_PHASES.has(run.phase)) {
      fail('RUN_NOT_CONTINUABLE', '当前任务已经进入终态');
    } else if (run.desiredState === 'paused' && run.phase !== 'paused') {
      fail('RUN_STILL_PAUSING', '当前任务仍在暂停收尾；请等待活动 claim 落库或升级为取消');
    } else if (preset.confirmedAt !== run.presetConfirmedAt) {
      fail('PRESET_REVISION_MISMATCH', '界面配置已变化，请保存并开始新任务');
    }
    if (run.persistenceRecovery.state === 'blocked') {
      run = updateBuiltinGenerationRun(run, {
        desiredState: 'running', phase: 'recovering-output', lastError: '',
        persistenceRecovery: {
          ...run.persistenceRecovery, state: 'pending', blocked: 0,
          startedAt: now().toISOString(), nextRetryAt: null,
          message: '正在重新检查未落库图片的 claim、输出和提示词证据。'
        }
      }, now().toISOString());
      await writeRun(projectId, run);
      schedulePersistenceRecovery(projectId);
      return publicStatus(projectId, run, handoff, preset);
    }
    if (handoff.reasonCode === 'ACTIVE_STATE_UNOWNED') {
      run = updateBuiltinGenerationRun(run, {
        desiredState: 'running', phase: 'recovering-output', nextRetryAt: null, lastError: ''
      }, now().toISOString());
      await writeRun(projectId, run);
      return reconcileLocked(projectId, run);
    }
    if (handoff.reasonCode === 'USER_PAUSED' && Number(handoff.counts?.active ?? 0) > 0) {
      await imagegenHandoffService.cancelCurrent({ projectId });
    }
    run = updateBuiltinGenerationRun(run, {
      desiredState: 'running', phase: 'recovering', nextRetryAt: null, lastError: ''
    }, now().toISOString());
    await writeRun(projectId, run);
    return reconcileLocked(projectId, run);
  });

  const abandonRecovery = ({ projectId }) => withProjectSerial(projectId, async () => {
    let run = await readRun(projectId);
    if (run?.projectIntegrityBlocked) {
      fail('PROJECT_INTEGRITY_BLOCKED', '项目正式状态冲突尚未解决，禁止放弃冲突结果');
    }
    const cancellationBlocked = run?.desiredState === 'cancelled'
      && run?.cancellation.state === 'blocked';
    if (!run || (run.persistenceRecovery.state !== 'blocked' && !cancellationBlocked)) {
      fail('RUN_RECOVERY_NOT_BLOCKED', '当前没有需要放弃并重新生成的悬空结果');
    }
    const result = await imagegenHandoffService.abandonRecovery({ projectId });
    const retryQueued = result.retryQueuedDuringRecovery ?? 0;
    if (cancellationBlocked) {
      run = updateBuiltinGenerationRun(run, {
        phase: run.postCancelIntent === 'rebuild' ? 'cancelling_rebuild' : 'cancelling',
        nextRetryAt: null,
        lastError: '',
        persistenceRecovery: {
          ...run.persistenceRecovery,
          state: 'retry_queued',
          retryQueued: run.persistenceRecovery.retryQueued + retryQueued,
          blocked: 0,
          nextRetryAt: null,
          message: `${retryQueued} 张冲突悬空结果已放弃；正在继续安全结束旧队列。`
        },
        cancellation: {
          ...run.cancellation,
          state: 'draining',
          active: 0,
          retryQueued: run.cancellation.retryQueued + retryQueued,
          blocked: 0,
          message: run.postCancelIntent === 'rebuild'
            ? '冲突悬空结果已放弃；旧队列收尾后将自动重新判断并从头重建。'
            : '冲突悬空结果已放弃；正在继续安全结束旧队列。'
        },
        sessionTermination: {
          ...run.sessionTermination,
          state: 'draining',
          activeClaims: 0,
          message: '旧 claim 已失去写入资格，正在完成队列关闭。'
        }
      }, now().toISOString());
      await writeRun(projectId, run);
      return reconcileLocked(projectId, run);
    }
    run = updateBuiltinGenerationRun(run, {
      desiredState: 'running', phase: 'recovering', nextRetryAt: null, lastError: '',
      persistenceRecovery: {
        ...run.persistenceRecovery, state: 'retry_queued', retryQueued, blocked: 0,
        nextRetryAt: null,
        message: `${retryQueued} 张悬空结果已安全放弃并重新进入普通出图队列。`
      }
    }, now().toISOString());
    await writeRun(projectId, run);
    return reconcileLocked(projectId, run);
  });

  const pause = ({ projectId }) => withProjectSerial(projectId, async () => {
    let run = await readRun(projectId);
    if (run?.projectIntegrityBlocked) {
      fail('PROJECT_INTEGRITY_BLOCKED', '项目正式状态冲突尚未解决，禁止暂停或改变旧会话');
    }
    const preset = await builtinBatchService.readPreset({ projectId });
    if (!run) {
      if (!preset) fail('RUN_NOT_PAUSABLE', '当前没有可暂停的任务');
      const timestamp = now().toISOString();
      run = createBuiltinGenerationRun({
        runId: makeRunId(createUuid()), mode: 'reuse-or-build',
        presetConfirmedAt: preset.confirmedAt, now: timestamp
      });
    }
    if (TERMINAL_PHASES.has(run.phase) || run.desiredState === 'cancelled') {
      fail('RUN_NOT_PAUSABLE', '当前任务已经进入终态');
    }
    run = updateBuiltinGenerationRun(run, {
      desiredState: 'paused', phase: 'pausing', nextRetryAt: null
    }, now().toISOString());
    await writeRun(projectId, run);
    return reconcileLocked(projectId, run);
  });

  const cancel = ({ projectId }) => withProjectSerial(projectId, async () => {
    let run = await readRun(projectId);
    if (run?.projectIntegrityBlocked) {
      fail('PROJECT_INTEGRITY_BLOCKED', '项目正式状态冲突尚未解决，禁止绕过冲突取消队列');
    }
    if (!run) {
      const [preset, handoff] = await Promise.all([
        builtinBatchService.readPreset({ projectId }),
        imagegenHandoffService.getStatus({ projectId })
      ]);
      if (!preset || handoff.queueEstablished !== true || handoff.status === 'completed') {
        fail('RUN_NOT_CANCELLABLE', '当前没有可取消的任务');
      }
      const timestamp = now().toISOString();
      run = createBuiltinGenerationRun({
        runId: makeRunId(createUuid()), mode: 'reuse-or-build',
        presetConfirmedAt: preset.confirmedAt, now: timestamp
      });
    }
    if (run.desiredState === 'cancelled' || CANCELLING_PHASES.has(run.phase)) {
      fail('RUN_ALREADY_CANCELLING', '当前任务已经在安全收尾');
    }
    run = beginCancellation(run, { postCancelIntent: 'none' });
    await writeRun(projectId, run);
    return reconcileLocked(projectId, run);
  });

  const cancelPendingRebuild = ({ projectId }) => withProjectSerial(projectId, async () => {
    let run = await readRun(projectId);
    if (!run || run.postCancelIntent !== 'rebuild' || run.pendingRebuildConfig === null
      || run.desiredState !== 'cancelled') {
      fail('PENDING_REBUILD_NOT_FOUND', '当前没有已登记的自动重建');
    }
    run = updateBuiltinGenerationRun(run, {
      phase: 'cancelling',
      postCancelIntent: 'none',
      pendingRebuildConfig: null,
      cancellation: {
        ...run.cancellation,
        message: '已取消自动重建；旧队列仍会继续安全收尾，完成后停在已取消状态。'
      }
    }, now().toISOString());
    await writeRun(projectId, run);
    return reconcileLocked(projectId, run);
  });

  return Object.freeze({
    continueRun, abandonRecovery, pause, cancel, cancelPendingRebuild
  });
}
