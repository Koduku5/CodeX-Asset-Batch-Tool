import { TERMINAL_PHASES } from './supervisor-policy.mjs';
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
        runId: makeRunId(createUuid()), mode: 'reuse-or-build',
        presetConfirmedAt: preset.confirmedAt, now: timestamp
      });
    } else if (TERMINAL_PHASES.has(run.phase)) {
      fail('RUN_NOT_CONTINUABLE', '当前任务已经进入终态');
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
    if (!run || run.persistenceRecovery.state !== 'blocked') {
      fail('RUN_RECOVERY_NOT_BLOCKED', '当前没有需要放弃并重新生成的悬空结果');
    }
    const result = await imagegenHandoffService.abandonRecovery({ projectId });
    const retryQueued = result.retryQueuedDuringRecovery ?? 0;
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
    const preset = await builtinBatchService.readPreset({ projectId });
    if (!run) {
      if (!preset) fail('RUN_NOT_PAUSABLE', '当前没有可暂停的任务');
      const timestamp = now().toISOString();
      run = createBuiltinGenerationRun({
        runId: makeRunId(createUuid()), mode: 'reuse-or-build',
        presetConfirmedAt: preset.confirmedAt, now: timestamp
      });
    }
    if (TERMINAL_PHASES.has(run.phase)) fail('RUN_NOT_PAUSABLE', '当前任务已经进入终态');
    run = updateBuiltinGenerationRun(run, {
      desiredState: 'paused', phase: 'pausing', nextRetryAt: null
    }, now().toISOString());
    await writeRun(projectId, run);
    return reconcileLocked(projectId, run);
  });

  const cancel = ({ projectId }) => withProjectSerial(projectId, async () => {
    let run = await readRun(projectId);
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
    run = updateBuiltinGenerationRun(run, {
      desiredState: 'cancelled', phase: 'pausing', nextRetryAt: null
    }, now().toISOString());
    await writeRun(projectId, run);
    return reconcileLocked(projectId, run);
  });

  return Object.freeze({ continueRun, abandonRecovery, pause, cancel });
}
