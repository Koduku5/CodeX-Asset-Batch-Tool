import { CANCELLING_PHASES, TERMINAL_PHASES } from './supervisor-policy.mjs';
import {
  beginGenerationCancellation,
  bindGenerationControl
} from './generation-control-port.mjs';
import {
  createBuiltinGenerationRun,
  makeRunId,
  nextBuiltinGenerationControlRevision,
  updateBuiltinGenerationRun
} from './supervisor-state.mjs';

export function createBuiltinGenerationSupervisorCommands({
  withProjectSerial,
  withRunFileLock,
  withObservedRun,
  readRun,
  writeRun,
  builtinBatchService,
  imagegenHandoffService,
  reconcileLocked,
  publicStatus,
  now,
  createUuid,
  fail
}) {
  const continueRun = ({ projectId }) => withProjectSerial(projectId, async () => {
    const continuedRun = await withRunFileLock(projectId, async () => {
      let current = await readRun(projectId);
      if (current?.projectIntegrityBlocked) {
        fail('PROJECT_INTEGRITY_BLOCKED', '项目正式状态冲突尚未解决，禁止继续批次');
      }
      if (!current || current.desiredState !== 'paused' || current.phase !== 'paused') {
        if (current?.desiredState === 'paused' && current.phase === 'pausing') {
          fail('RUN_STILL_PAUSING', '当前任务仍在暂停收尾；请等待活动 claim 落库或升级为取消');
        }
        fail('RUN_NOT_CONTINUABLE', '只有已完全暂停的当前批次可以继续');
      }
      current = updateBuiltinGenerationRun(current, {
        controlRevision: nextBuiltinGenerationControlRevision(current),
        desiredState: 'running',
        phase: 'recovering',
        nextRetryAt: null,
        lastError: ''
      }, now().toISOString());
      await writeRun(projectId, current);
      return current;
    });
    const control = await bindGenerationControl({
      resolveGenerationControl: imagegenHandoffService.resolveGenerationControl,
      projectId,
      run: continuedRun
    });
    const resumed = await withObservedRun(
      projectId,
      continuedRun,
      () => control.resumeGeneration()
    );
    if (!resumed.matched) return reconcileLocked(projectId, resumed.run);
    return reconcileLocked(projectId, continuedRun);
  });

  const abandonRecovery = ({ projectId }) => withProjectSerial(projectId, async () => {
    const run = await withRunFileLock(projectId, async () => {
      let current = await readRun(projectId);
      if (current?.projectIntegrityBlocked) {
        fail('PROJECT_INTEGRITY_BLOCKED', '项目正式状态冲突尚未解决，禁止放弃冲突结果');
      }
      if (Number(current?.blockedCount ?? 0) > 0
        || Array.isArray(current?.quarantinedResults) && current.quarantinedResults.length > 0) {
        fail(
          'QUARANTINE_ACTION_REQUIRED',
          '隔离结果只能通过重新检查证据或经二次确认的放弃操作处理，不得使用旧恢复入口重新入队'
        );
      }
      const cancellationBlocked = current?.desiredState === 'cancelled'
        && current?.cancellation.state === 'blocked';
      if (cancellationBlocked) {
        fail(
          'CANCELLATION_RECOVERY_NOT_ABANDONABLE',
          '取消收尾只能继续使用已绑定旧 execution 的 RecoveryPort，不能放弃并重新生成'
        );
      }
      if (!current || current.persistenceRecovery.state !== 'blocked') {
        fail('RUN_RECOVERY_NOT_BLOCKED', '当前没有需要放弃并重新生成的悬空结果');
      }
      const result = await imagegenHandoffService.abandonRecovery({ projectId });
      const retryQueued = result.retryQueuedDuringRecovery ?? 0;
      current = updateBuiltinGenerationRun(current, {
        controlRevision: nextBuiltinGenerationControlRevision(current),
        desiredState: 'running', phase: 'recovering', nextRetryAt: null, lastError: '',
        persistenceRecovery: {
          ...current.persistenceRecovery, state: 'retry_queued', retryQueued, blocked: 0,
          nextRetryAt: null,
          message: `${retryQueued} 张悬空结果已安全放弃并重新进入普通出图队列。`
        }
      }, now().toISOString());
      await writeRun(projectId, current);
      return current;
    });
    return reconcileLocked(projectId, run);
  });

  const pause = ({ projectId }) => withProjectSerial(projectId, async () => {
    const run = await withRunFileLock(projectId, async () => {
      let current = await readRun(projectId);
      if (current?.projectIntegrityBlocked) {
        fail('PROJECT_INTEGRITY_BLOCKED', '项目正式状态冲突尚未解决，禁止暂停或改变旧会话');
      }
      const preset = await builtinBatchService.readPreset({ projectId });
      if (!current) {
        if (!preset) fail('RUN_NOT_PAUSABLE', '当前没有可暂停的任务');
        const timestamp = now().toISOString();
        current = createBuiltinGenerationRun({
          runId: makeRunId(createUuid()), mode: 'reuse-or-build',
          presetConfirmedAt: preset.confirmedAt, now: timestamp
        });
      }
      if (TERMINAL_PHASES.has(current.phase) || current.desiredState === 'cancelled') {
        fail('RUN_NOT_PAUSABLE', '当前任务已经进入终态');
      }
      current = updateBuiltinGenerationRun(current, {
        controlRevision: nextBuiltinGenerationControlRevision(current),
        desiredState: 'paused', phase: 'pausing', nextRetryAt: null
      }, now().toISOString());
      await writeRun(projectId, current);
      return current;
    });
    return reconcileLocked(projectId, run);
  });

  const cancel = ({ projectId }) => {
    const requestedAt = now().toISOString();
    return withProjectSerial(projectId, async () => {
      const run = await withRunFileLock(projectId, async () => {
        let current = await readRun(projectId);
        if (current?.projectIntegrityBlocked) {
          fail('PROJECT_INTEGRITY_BLOCKED', '项目正式状态冲突尚未解决，禁止绕过冲突取消队列');
        }
        if (!current) {
          const [preset, handoff] = await Promise.all([
            builtinBatchService.readPreset({ projectId }),
            imagegenHandoffService.getStatus({ projectId })
          ]);
          if (!preset || handoff.queueEstablished !== true || handoff.status === 'completed') {
            fail('RUN_NOT_CANCELLABLE', '当前没有可取消的任务');
          }
          const timestamp = now().toISOString();
          current = createBuiltinGenerationRun({
            runId: makeRunId(createUuid()), mode: 'reuse-or-build',
            presetConfirmedAt: preset.confirmedAt, now: timestamp
          });
        }
        if (current.desiredState === 'cancelled' || CANCELLING_PHASES.has(current.phase)) {
          fail(
            'RUN_ALREADY_CANCELLING',
            '旧任务已在安全收尾，不能重复提交取消；已登记的自动重建可使用单独操作取消。'
          );
        }
        if (TERMINAL_PHASES.has(current.phase)) {
          fail('RUN_NOT_CANCELLABLE', '当前任务已经结束，不能再次取消');
        }
        current = beginGenerationCancellation({
          run: current,
          postCancelIntent: 'none',
          pendingRebuildConfig: null,
          observedAt: requestedAt
        });
        await writeRun(projectId, current);
        return current;
      });
      return reconcileLocked(projectId, run);
    });
  };

  const cancelPendingRebuild = ({ projectId }) => withRunFileLock(projectId, async () => {
    let run = await readRun(projectId);
    if (run?.projectIntegrityBlocked) {
      fail(
        'PROJECT_INTEGRITY_BLOCKED',
        '项目正式状态冲突尚未解决，禁止修改自动重建意图'
      );
    }
    if (!run || run.postCancelIntent !== 'rebuild'
      || (run.pendingRebuildConfig === null && run.pendingRebuildPreparation === null)
      || run.desiredState !== 'cancelled'
      || !['cancelling_rebuild', 'attention-required'].includes(run.phase)) {
      fail('PENDING_REBUILD_NOT_FOUND', '当前没有已登记的自动重建');
    }
    if (typeof builtinBatchService.cancelSealedRebuildPreset !== 'function') {
      fail('REBUILD_CANCELLATION_UNAVAILABLE', '自动重建取消决策服务不可用');
    }
    const pendingRunId = run.pendingRebuildConfig?.pendingRunId
      ?? run.pendingRebuildPreparation?.pendingRunId;
    await builtinBatchService.cancelSealedRebuildPreset({ projectId, pendingRunId });
    run = updateBuiltinGenerationRun(run, {
      phase: run.cancellation.state === 'completed' ? 'cancelled' : 'cancelling',
      postCancelIntent: 'none',
      pendingRebuildConfig: null,
      pendingRebuildPreparation: null,
      cancellation: {
        ...run.cancellation,
        message: '已取消自动重建；旧队列仍会继续安全收尾，完成后停在已取消状态。'
      }
    }, now().toISOString());
    await writeRun(projectId, run);
    const [handoff, preset] = await Promise.all([
      imagegenHandoffService.getStatus({ projectId }),
      builtinBatchService.readPreset({ projectId })
    ]);
    return publicStatus(projectId, run, handoff, preset);
  });

  return Object.freeze({
    continueRun, abandonRecovery, pause, cancel, cancelPendingRebuild
  });
}
