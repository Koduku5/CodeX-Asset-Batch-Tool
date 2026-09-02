import { isDeepStrictEqual } from 'node:util';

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

const runtimeAdmissionUnavailable = (error) => [
  'CODEX_RUNTIME_ADMISSION_CLOSED',
  'CODEX_APP_SERVER_UNAVAILABLE',
  'IMAGEGEN_PRODUCTION_RUNTIME_UNAVAILABLE'
].includes(String(error?.code ?? ''));

// The filesystem handoff inspector proves this only after it has checked the
// queue, progress, durable locks and late state snapshots. It is therefore
// safe to close a historical cancellation when its coordinator is temporarily
// unavailable, but only when no old execution or claim remains to control.
// QUEUE_NOT_BUILT is also such a proof: the inspector found no generation
// queue and no durable execution or pipeline lock. This specifically repairs
// historical cancellation snapshots left behind after their old queue was
// removed; it does not admit a queue that is merely paused or blocked.
const handoffProvesNoActiveExecution = (handoff) => (
  (
    handoff?.status === 'ready'
    && handoff?.reasonCode === 'READY'
  )
  || (
    handoff?.status === 'blocked'
    && handoff?.reasonCode === 'QUEUE_NOT_BUILT'
  )
) && Number(handoff?.counts?.active ?? 0) === 0
  && handoff?.activeBackend === null;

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
    const observedRunId = run.runId;
    const observedControlRevision = run.controlRevision;
    const pendingConfigMatches = (current) => Boolean(
      current?.runId === observedRunId
      && current.controlRevision === observedControlRevision
      && current.desiredState === 'cancelled'
      && current.postCancelIntent === 'rebuild'
      && current.projectIntegrityBlocked === false
      && current.cancellation.state === 'completed'
      && isDeepStrictEqual(current.pendingRebuildConfig, pendingConfig)
    );
    let activationCommit;
    try {
      if (typeof builtinBatchService.activateSealedRebuildPreset !== 'function') {
        fail('REBUILD_SNAPSHOT_UNAVAILABLE', '自动重建封存配置激活服务不可用');
      }
      const activateAndCommit = () => withRunFileLock(projectId, async () => {
        const latest = await readRun(projectId);
        if (!pendingConfigMatches(latest)) {
          return { committed: false, run: latest, preset: null };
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
          now: now().toISOString(),
          controlRevision: nextBuiltinGenerationControlRevision(latest)
        });
        await writeRun(projectId, nextRun);
        return { committed: true, run: nextRun, preset: activated };
      });
      activationCommit = projectIntegrityGate === null
        ? await activateAndCommit()
        : await projectIntegrityGate.withProjectIntegrityClear(
            { projectId },
            activateAndCommit
          );
    } catch (error) {
      if (error?.code === 'SEALED_REBUILD_CANCELLED') {
        run = await withRunFileLock(projectId, async () => {
          const current = await readRun(projectId);
          if (!pendingConfigMatches(current)) return current;
          const next = updateBuiltinGenerationRun(current, {
            phase: current.cancellation.state === 'completed' ? 'cancelled' : 'cancelling',
            postCancelIntent: 'none',
            pendingRebuildConfig: null,
            pendingRebuildPreparation: null,
            nextRetryAt: null,
            lastError: ''
          }, now().toISOString());
          await writeRun(projectId, next);
          return next;
        });
        return publicStatus(projectId, run, handoff, preset);
      }
      run = await withRunFileLock(projectId, async () => {
        const current = await readRun(projectId);
        if (!current || current.runId !== observedRunId
          || current.postCancelIntent !== 'rebuild') return current;
        const projectIntegrityBlocked = error?.code === 'PROJECT_INTEGRITY_GATE_ACTIVE';
        const next = updateBuiltinGenerationRun(current, {
          phase: 'attention-required',
          projectIntegrityBlocked: projectIntegrityBlocked
            ? true
            : current.projectIntegrityBlocked,
          nextRetryAt: null,
          lastError: projectIntegrityBlocked
            ? '项目正式状态冲突阻止自动重建'
            : safeSupervisorMessage(error, '自动重建激活失败')
        }, now().toISOString());
        await writeRun(projectId, next);
        return next;
      });
      return publicStatus(projectId, run, handoff, preset);
    }
    return publicStatus(
      projectId,
      activationCommit.run,
      handoff,
      activationCommit.preset ?? preset
    );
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
    if (runtimeAdmissionUnavailable(error) && handoffProvesNoActiveExecution(handoff)) {
      const completed = await commitObservedRun(projectId, run, (current) => (
        updateBuiltinGenerationRun(current, {
          phase: 'cancelled',
          nextRetryAt: null,
          lastError: '',
          cancellation: {
            ...current.cancellation,
            state: 'completed',
            completedAt: observedAt,
            active: 0,
            message: '已确认旧出图没有活动 claim 或执行租约；无需等待 App Server 即完成取消。'
          },
          sessionTermination: {
            ...current.sessionTermination,
            state: 'acknowledged',
            acknowledgedAt: observedAt,
            activeClaims: 0,
            message: '已确认没有需要 App Server 接管的旧 execution。'
          }
        }, observedAt)
      ));
      if (!completed.committed) return reconcileLocked(projectId, completed.run);
      return publicStatus(projectId, completed.run, handoff, preset);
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
