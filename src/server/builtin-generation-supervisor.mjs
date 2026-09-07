import { randomUUID } from 'node:crypto';

import {
  CANCELLING_PHASES,
  isTime,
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
  nextBuiltinGenerationControlRevision,
  updateBuiltinGenerationRun
} from './builtin-generation/supervisor-state.mjs';
import {
  createPersistenceRecoveryController
} from './builtin-generation/persistence-recovery.mjs';
import { createBuiltinGenerationSupervisorCommands } from './builtin-generation/supervisor-commands.mjs';
import { createClassificationTaskCoordinator } from './builtin-generation/classification-task-coordinator.mjs';
import {
  bindGenerationControl,
  stopBoundGenerationClaims
} from './builtin-generation/generation-control-port.mjs';
import { createPendingRebuildConfig, pendingRebuildPreparationJobKey, pendingRebuildPreparationKey, samePendingRebuildPreparation, shutdownPendingRebuildPreparations } from './builtin-generation/pending-rebuild-config-contract.mjs';
import {
  createUnavailableQuarantineActionResolver,
  validateQuarantineActionResolution
} from './builtin-generation/quarantine-action-resolver.mjs';
import { createBuiltinGenerationReconciliationController } from './builtin-generation/supervisor-reconciliation.mjs';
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
export function createBuiltinGenerationSupervisor({
  resolveProjectRoot,
  scanProjects,
  builtinBatchService,
  imagegenHandoffService,
  classificationService,
  recoveryPort = null,
  resolveGenerationControl = null,
  projectIntegrityGate = null,
  prepareGeneration = async () => {},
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
  if (recoveryPort !== null && typeof recoveryPort.recoverProject !== 'function') {
    throw new TypeError('recoveryPort must expose recoverProject');
  }
  if (resolveGenerationControl !== null && typeof resolveGenerationControl !== 'function') {
    throw new TypeError('resolveGenerationControl must be a function');
  }
  if (projectIntegrityGate !== null
    && (typeof projectIntegrityGate.readProjectGate !== 'function'
      || typeof projectIntegrityGate.withProjectIntegrityClear !== 'function')) {
    throw new TypeError(
      'projectIntegrityGate must expose readProjectGate and withProjectIntegrityClear'
    );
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
        ...(resolveGenerationControl === null ? {} : { resolveGenerationControl }),
        pauseCurrent: blockLegacyControl,
        resumeCurrent: blockLegacyControl,
        cancelCurrent: blockLegacyControl,
        recoverCurrent: blockLegacyControl,
        abandonRecovery: blockLegacyControl,
        discardQueue: blockLegacyControl,
        releasePreparedManagedExecution: imagegenHandoffService.releasePreparedManagedExecution
      })
    : imagegenHandoffService;
  const withProjectSerial = createProjectSerialExecutor();
  const {
    readRun, writeRun, withRunFileLock, withObservedRun, commitObservedRun
  } = createBuiltinGenerationSupervisorStore({
    resolveProjectRoot,
    fail
  });
  const persistenceRecovery = createPersistenceRecoveryController({
    readRun, commitObservedRun, withProjectSerial,
    recoveryPort,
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

  const {
    scheduleRetry, schedulePersistenceRecovery, publicStatus,
    reconcileLocked, reconcile: reconcileCore, recoverFromError
  } = createBuiltinGenerationReconciliationController({
    readRun, writeRun, withProjectSerial, withRunFileLock, withObservedRun, commitObservedRun,
    persistenceRecovery, builtinBatchService,
    projectIntegrityGate,
    imagegenHandoffService: controlledImagegenHandoffService,
    taskForRun, activeClassificationTask, startClassification, pauseClassificationTask,
    tryReuseClassification, abortClassificationReuse, now, random,
    retryBaseMs, retryMaxMs, handoffPendingMs, fail
  });

  const pendingRebuildPreparationJobs = new Map();
  let shuttingDown = false;
  const markRebuildPreparationFailure = async (projectId, expectedRunId, expected, error) => (
    withProjectSerial(projectId, async () => {
      return withRunFileLock(projectId, async () => {
        const current = await readRun(projectId);
        if (!samePendingRebuildPreparation(current, expectedRunId, expected)) return false;
        const next = updateBuiltinGenerationRun(current, {
          phase: 'attention-required',
          nextRetryAt: null,
          lastError: safeSupervisorMessage(error, '自动重建快照未能安全冻结')
        }, now().toISOString());
        await writeRun(projectId, next);
        return true;
      });
    })
  );
  const ensurePendingRebuildPreparation = (projectId, observedRun) => {
    if (shuttingDown) return null;
    const expected = observedRun?.pendingRebuildPreparation;
    const key = pendingRebuildPreparationKey(observedRun);
    if (!expected || !key) return null;
    const jobKey = pendingRebuildPreparationJobKey(projectId, key);
    const existing = pendingRebuildPreparationJobs.get(jobKey);
    if (existing) return existing.promise;
    const controller = new AbortController();
    const promise = (async () => {
      let pendingConfig;
      try {
        if (typeof controlledImagegenHandoffService.resolveGenerationControl === 'function') {
          const control = await bindGenerationControl({
            resolveGenerationControl: controlledImagegenHandoffService.resolveGenerationControl,
            projectId,
            run: observedRun
          });
          await stopBoundGenerationClaims({
            control,
            operationId: `rebuild-preparing:${projectId}:${observedRun.runId}:${expected.pendingRunId}`
          });
        } else if (productionCoordinatorEnabled) {
          fail(
            'GENERATION_CONTROL_ADMISSION_UNAVAILABLE',
            '普通出图 production control 无法在 rebuild 快照准备前停止新 claim'
          );
        } else {
          await controlledImagegenHandoffService.pauseCurrent({ projectId });
        }
        if (typeof builtinBatchService.sealPendingRebuildPreset !== 'function'
          || typeof builtinBatchService.freezeSealedRebuildCandidates !== 'function') {
          fail('REBUILD_SNAPSHOT_UNAVAILABLE', '自动重建冻结服务不可用');
        }
        const sealed = await builtinBatchService.sealPendingRebuildPreset({
          projectId,
          pendingRunId: expected.pendingRunId,
          expectedConfirmedAt: expected.confirmedAt
        });
        const frozenCandidates = await builtinBatchService.freezeSealedRebuildCandidates({
          projectId,
          pendingRunId: expected.pendingRunId,
          expectedBatchFingerprint: sealed.configBasis.batchFingerprint,
          signal: controller.signal
        });
        pendingConfig = createPendingRebuildConfig({
          ...sealed.configBasis,
          candidateFingerprint: frozenCandidates.candidateFingerprint
        });
      } catch (error) {
        if (!controller.signal.aborted) {
          await markRebuildPreparationFailure(projectId, observedRun.runId, expected, error);
        }
        return;
      }
      const committed = await withProjectSerial(projectId, async () => {
        return withRunFileLock(projectId, async () => {
          const current = await readRun(projectId);
        if (!samePendingRebuildPreparation(current, observedRun.runId, expected)) return false;
          const next = updateBuiltinGenerationRun(current, {
            pendingRebuildConfig: pendingConfig,
            pendingRebuildPreparation: null
          }, now().toISOString());
          await writeRun(projectId, next);
          return true;
        });
      });
      if (committed) await reconcileCore(projectId);
    })().finally(() => {
      if (pendingRebuildPreparationJobs.get(jobKey)?.promise === promise) {
        pendingRebuildPreparationJobs.delete(jobKey);
      }
    });
    pendingRebuildPreparationJobs.set(jobKey, { key, promise, controller });
    promise.catch(() => {});
    return promise;
  };
  const shutdown = () => {
    shuttingDown = true;
    return shutdownPendingRebuildPreparations(pendingRebuildPreparationJobs, shutdownClassificationTasks);
  };
  const reconcile = async (projectId) => {
    const run = await readRun(projectId);
    if (run?.pendingRebuildPreparation) {
      ensurePendingRebuildPreparation(projectId, run);
    }
    return reconcileCore(projectId);
  };

  const start = async ({ projectId, mode, expectedPresetConfirmedAt }) => {
    const requestObservedAt = now().toISOString();
    if (!['reuse-or-build', 'reclassify-selected'].includes(mode)) {
      fail('INVALID_RUN_MODE', '内置出图任务模式无效', { status: 400 });
    }
    if (!isTime(expectedPresetConfirmedAt)) {
      fail('INVALID_PRESET_REVISION', '批次配置确认时间无效', { status: 400 });
    }
    // An active run already passed preparation. A rebuild first registers safe drain;
    // it must not try to acquire an idle lease while the old generation still owns it.
    // Preparation creates gallery batches, whose admission also uses withProjectSerial.
    const observedRun = await readRun(projectId);
    if (!observedRun || TERMINAL_PHASES.has(observedRun.phase)) await prepareGeneration(projectId);
    const result = await withProjectSerial(projectId, async () => {
    if (projectIntegrityGate !== null
      && await projectIntegrityGate.readProjectGate({ projectId })) {
      fail('PROJECT_INTEGRITY_BLOCKED', '项目正式状态冲突尚未解决，禁止开始或重建批次');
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
      let drainingRun = await withRunFileLock(projectId, async () => {
        const currentRun = await readRun(projectId);
        const currentIsActive = Boolean(currentRun && !TERMINAL_PHASES.has(currentRun.phase));
        if (currentRun?.projectIntegrityBlocked) {
          fail('PROJECT_INTEGRITY_BLOCKED', '项目正式状态冲突尚未解决，禁止开始或重建批次');
        }
        if (currentIsActive && (currentRun.desiredState === 'cancelled'
          || CANCELLING_PHASES.has(currentRun.phase))) {
          fail('RUN_ALREADY_CANCELLING', '旧任务正在安全收尾，不能重复登记取消或 rebuild');
        }
        if (!currentIsActive || currentRun.runId !== existingRun.runId) {
          fail('RUN_ALREADY_ACTIVE', '当前批次状态已变化；请刷新后重试');
        }
        const requestedAt = currentRun.cancellation.startedAt ?? requestObservedAt;
        const deadlineAt = currentRun.cancellation.deadlineAt
          ?? new Date(Date.parse(requestedAt) + 60_000).toISOString();
        const next = updateBuiltinGenerationRun(currentRun, {
          controlRevision: nextBuiltinGenerationControlRevision(currentRun),
          desiredState: 'cancelled',
          phase: 'cancelling_rebuild',
          postCancelIntent: 'rebuild',
          pendingRebuildConfig: null,
          pendingRebuildPreparation: {
            version: 1,
            pendingRunId,
            confirmedAt: expectedPresetConfirmedAt,
            requestedAt,
            deadlineAt
          },
          nextRetryAt: null,
          cancellation: {
            ...currentRun.cancellation,
            state: 'requested',
            startedAt: requestedAt,
            deadlineAt,
            completedAt: null,
            message: '已停止领取新项目；最多用 1 分钟保存已生成图片，完成后自动从头重建。'
          },
          sessionTermination: {
            ...currentRun.sessionTermination,
            state: 'stop_requested',
            requestedAt,
            deadlineAt,
            acknowledgedAt: null,
            message: '已请求旧出图会话停止领取并安全退出。'
          }
        }, now().toISOString());
        await writeRun(projectId, next);
        return next;
      });
      try {
        const admissionControlResolver = controlledImagegenHandoffService.resolveGenerationControl;
        let control = null;
        if (typeof admissionControlResolver === 'function') {
          control = await bindGenerationControl({
            resolveGenerationControl: admissionControlResolver,
            projectId,
            run: drainingRun
          });
        } else if (productionCoordinatorEnabled) {
          fail(
            'GENERATION_CONTROL_ADMISSION_UNAVAILABLE',
            '普通出图 production control 无法在 rebuild 快照准备前停止新 claim'
          );
        }
        if (control) {
          await stopBoundGenerationClaims({
            control,
            operationId: `rebuild-preparing:${projectId}:${drainingRun.runId}:${pendingRunId}`
          });
        } else {
          await controlledImagegenHandoffService.pauseCurrent({ projectId });
        }
      } catch (error) {
        drainingRun = await withRunFileLock(projectId, async () => {
          const current = await readRun(projectId);
          if (!samePendingRebuildPreparation(
            current,
            drainingRun.runId,
            drainingRun.pendingRebuildPreparation
          )) return current ?? drainingRun;
          const next = updateBuiltinGenerationRun(current, {
            phase: 'attention-required',
            nextRetryAt: null,
            lastError: safeSupervisorMessage(error, '未能证明 rebuild admission 已关闭'),
            cancellation: {
              ...current.cancellation,
              state: 'blocked',
              message: '自动重建已登记，但停止新 claim 的证明失败；不会开始冻结或新批次。'
            }
          }, now().toISOString());
          await writeRun(projectId, next);
          return next;
        });
        const [handoff, preset] = await Promise.all([
          controlledImagegenHandoffService.getStatus({ projectId }).catch(() => null),
          builtinBatchService.readPreset({ projectId }).catch(() => null)
        ]);
        return { status: publicStatus(projectId, drainingRun, handoff, preset) };
      }
      return { pendingPreparation: drainingRun };
    }
    if (existingIsActive) {
      fail('RUN_ALREADY_ACTIVE', '当前批次仍在运行；请先暂停、取消，或选择从头重建');
    }
    const preset = await builtinBatchService.readPreset({ projectId });
    if (!preset || preset.confirmedAt !== expectedPresetConfirmedAt) {
      fail('PRESET_REVISION_MISMATCH', '批次配置已变化，未启动旧配置任务');
    }
    const run = await withRunFileLock(projectId, async () => {
      const latest = await readRun(projectId);
      if (latest?.projectIntegrityBlocked) {
        fail('PROJECT_INTEGRITY_BLOCKED', '项目正式状态冲突尚未解决，禁止开始或重建批次');
      }
      if (latest && !TERMINAL_PHASES.has(latest.phase)) {
        fail('RUN_ALREADY_ACTIVE', '当前批次状态已变化；请刷新后重试');
      }
      const timestamp = now().toISOString();
      const created = createBuiltinGenerationRun({
        runId: makeRunId(createUuid()),
        mode,
        presetConfirmedAt: expectedPresetConfirmedAt,
        now: timestamp,
        controlRevision: latest
          ? nextBuiltinGenerationControlRevision(latest)
          : 0
      });
      await writeRun(projectId, created);
      return created;
    });
    try {
      return { status: await reconcileLocked(projectId, run) };
    } catch (error) {
      return { status: await recoverFromError(projectId, run, error) };
    }
    });
    if (result.pendingPreparation) {
      ensurePendingRebuildPreparation(projectId, result.pendingPreparation);
      return reconcileCore(projectId);
    }
    return result.status;
  };

  const { continueRun, abandonRecovery, pause, cancel, cancelPendingRebuild } =
    createBuiltinGenerationSupervisorCommands({
      withProjectSerial, withRunFileLock, withObservedRun,
      readRun, writeRun, builtinBatchService,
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
          lastError: '',
          sessionTermination: {
            ...run.sessionTermination,
            executionId: execution.executionId
          }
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
      if (projectIntegrityGate !== null
        && await projectIntegrityGate.readProjectGate({ projectId })) {
        fail('PROJECT_INTEGRITY_BLOCKED', '项目正式状态冲突尚未解决，不能创建新的图库任务');
      }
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
      if (projectIntegrityGate !== null
        && await projectIntegrityGate.readProjectGate({ projectId })) {
        fail('PROJECT_INTEGRITY_BLOCKED', integrityMessage);
      }
      let run = await readRun(projectId);
      if (run?.projectIntegrityBlocked) {
        fail('PROJECT_INTEGRITY_BLOCKED', integrityMessage);
      }
      if (Number(run?.blockedCount ?? 0) > 0
        || (Array.isArray(run?.quarantinedResults) && run.quarantinedResults.length > 0)) {
        fail('QUARANTINED_RESULTS_UNRESOLVED', quarantineMessage);
      }
      // A deletion request must never race a cancelling run, but it also must
      // not be permanently blocked by a stale "cancelling" snapshot.  The
      // cancellation controller owns the exact claim inventory, so reconcile
      // it once while holding the same project serial lock before deciding
      // whether there is still anything to protect.
      if (run && !TERMINAL_PHASES.has(run.phase)
        && (run.desiredState === 'cancelled' || CANCELLING_PHASES.has(run.phase))) {
        await reconcileLocked(projectId, run);
        run = await readRun(projectId);
      }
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
    shutdown
  });
}
