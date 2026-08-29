import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { normalizeClaimFenceV1 } from '../../engine/scripts/lib/imagegen-claim-contract.mjs';
import {
  normalizeRecoveryFenceV1
} from './imagegen-recovery/contracts.mjs';
import { readTrustedImagegenTerminalOutcome } from './imagegen-app-server-attempt.mjs';
import { openImagegenGlobalScheduler } from './imagegen-global-scheduler.mjs';
import { PROJECT_ADMISSION_SET } from './imagegen-global-scheduler-contract.mjs';
import { createImagegenInvocationReceiptStore } from './imagegen-invocation-receipt-store.mjs';
import {
  createImagegenProductionExecutionController
} from './imagegen-production-execution-controller.mjs';
import {
  createImagegenProductionGrantController
} from './imagegen-production-grant-controller.mjs';
import {
  createImagegenProductionPreparationPort
} from './imagegen-production-preparation-port.mjs';
import {
  DEFAULT_EXECUTION_RENEW_INTERVAL_MS,
  DEFAULT_POLL_INTERVAL_MS,
  ImagegenProductionCoordinatorError,
  JOURNAL_FILENAME,
  LANES,
  MAX_ACTIONS_PER_POLL,
  actionKey,
  canonicalDirectory,
  claimKey,
  defaultGeneratedImagesRoot,
  defaultPinAdapterFactory,
  normalizeAccountContext,
  normalizeClaimResult,
  normalizeExecution,
  requireLanePort,
  requireManagedWorkspace,
  requireManager,
  requirePinAdapter,
  requireScheduler,
  safeError,
  safeText
} from './imagegen-production-coordinator-contracts.mjs';
import { createImagegenProjectClaimJournal } from './imagegen-project-claim-journal.mjs';

export { ImagegenProductionCoordinatorError };

/**
 * Account-wide production coordinator for all three ImageGen lanes.
 *
 * Lane ports own only project-local candidate claiming and exact settlement.
 * This coordinator is the sole owner of account reservations and runnable App
 * Server turns. In particular, a local claim never becomes executable until a
 * grant from this coordinator is routed to it.
 */
export const createImagegenProductionCoordinator = ({
  applicationStateRoot,
  codexAppServerManager,
  managedCodexWorkspace,
  managedCodexThreadStartCoordinator,
  lanePorts,
  runAppServerAttempt,
  createPinAdapter = defaultPinAdapterFactory,
  resolveGeneratedImagesRoot = defaultGeneratedImagesRoot,
  openScheduler = openImagegenGlobalScheduler,
  createJournal = createImagegenProjectClaimJournal,
  createReceipt = createImagegenInvocationReceiptStore,
  createClaimId = randomUUID,
  createNonce = randomUUID,
  readTrustedTerminalOutcome = readTrustedImagegenTerminalOutcome,
  projectIntegrityGate = null,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  executionRenewIntervalMs = DEFAULT_EXECUTION_RENEW_INTERVAL_MS,
  setTimer = setInterval,
  clearTimer = clearInterval,
  now = () => new Date()
} = {}) => {
  const stateRoot = canonicalDirectory(applicationStateRoot, 'applicationStateRoot');
  const manager = requireManager(codexAppServerManager);
  const workspace = requireManagedWorkspace(managedCodexWorkspace);
  if (!managedCodexThreadStartCoordinator) {
    throw new TypeError('managedCodexThreadStartCoordinator is required');
  }
  if (!Array.isArray(lanePorts) || lanePorts.length !== LANES.length) {
    throw new TypeError('exactly three ImageGen lane ports are required');
  }
  const ports = new Map(lanePorts.map((candidate) => {
    const port = requireLanePort(candidate);
    return [port.lane, port];
  }));
  if (ports.size !== LANES.length || LANES.some((lane) => !ports.has(lane))) {
    throw new TypeError('ImageGen lane ports must cover each canonical lane exactly once');
  }
  if (typeof runAppServerAttempt !== 'function' || typeof createPinAdapter !== 'function'
    || typeof resolveGeneratedImagesRoot !== 'function' || typeof openScheduler !== 'function'
    || typeof createJournal !== 'function' || typeof createReceipt !== 'function'
    || typeof createClaimId !== 'function' || typeof createNonce !== 'function'
    || typeof readTrustedTerminalOutcome !== 'function'
    || typeof now !== 'function' || typeof setTimer !== 'function' || typeof clearTimer !== 'function') {
    throw new TypeError('ImageGen production coordinator dependencies are invalid');
  }
  if (projectIntegrityGate !== null
    && typeof projectIntegrityGate.readProjectGate !== 'function') {
    throw new TypeError('projectIntegrityGate must expose readProjectGate');
  }
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 100 || pollIntervalMs > 60_000) {
    throw new TypeError('pollIntervalMs must be between 100 and 60000');
  }
  if (!Number.isSafeInteger(executionRenewIntervalMs)
    || executionRenewIntervalMs < 100
    || executionRenewIntervalMs > DEFAULT_EXECUTION_RENEW_INTERVAL_MS) {
    throw new TypeError('executionRenewIntervalMs must be between 100 and 300000');
  }

  const schedulers = new Map();
  const claims = new Map();
  const retainedRecoveryClaims = new Map();
  const projectClaimingStates = new Map();
  const actionFlights = new Map();
  let timer = null;
  let closed = false;
  let pollFlight = null;
  let lastError = null;
  let lastWarning = null;
  let lastPollAt = null;

  const readNow = () => {
    const value = now();
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
      throw new TypeError('now must return a valid Date');
    }
    return value;
  };

  const executionController = createImagegenProductionExecutionController({
    executionRenewIntervalMs,
    onExecutionRenewed(executionKey, renewed) {
      for (const record of claims.values()) {
        if (record.executionKey === executionKey) record.execution = renewed;
      }
    }
  });
  const { finishExecutionSlot } = executionController;
  const { initializeAuthorities, stageInputs } = createImagegenProductionPreparationPort({
    workspace,
    createJournal,
    createReceipt
  });

  const projectClaimingState = (projectId) => projectClaimingStates.get(projectId) ?? 'open';
  const projectClaimingOpen = (projectId) => projectClaimingState(projectId) === 'open';
  const projectGateOpen = async (projectId) => projectIntegrityGate === null
    || !await projectIntegrityGate.readProjectGate({ projectId });
  const verifyProjectGateInTransaction = async (record) => {
    if (await projectGateOpen(record.fence.projectId)) return true;
    const error = new ImagegenProductionCoordinatorError(
      'PROJECT_INTEGRITY_GATE_ACTIVE',
      '项目正式状态已被安全阻断，当前结果不得进入正式输出'
    );
    error.reasonCode = 'PROJECT_INTEGRITY_GATE_ACTIVE';
    throw error;
  };

  const reconcileSchedulerRuntime = async (scheduler, account) => {
    const snapshot = await scheduler.inspect();
    if (snapshot.runtimeGeneration === account.runtimeGeneration) return scheduler;
    await scheduler.switchRuntimeGeneration({
      operationId: `runtime-switch:${snapshot.runtimeGeneration}:${account.runtimeGeneration}`,
      expectedRuntimeGeneration: snapshot.runtimeGeneration,
      nextRuntimeGeneration: account.runtimeGeneration
    });
    return scheduler;
  };

  const schedulerFor = async (accountContext) => {
    const account = normalizeAccountContext(accountContext);
    const capacityRoot = join(stateRoot, 'state', 'imagegen-capacity');
    let capacityFiles = [];
    try {
      capacityFiles = await readdir(capacityRoot);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    for (const file of capacityFiles) {
      const match = /^([0-9a-f]{64})\.v1\.json$/u.exec(file);
      if (!match || match[1] === account.accountIdentityHash) continue;
      const foreignScheduler = requireScheduler(await openScheduler({
        applicationStateRoot: stateRoot,
        accountIdentityHash: match[1],
        initialRuntimeGeneration: account.runtimeGeneration
      }));
      const [foreignSnapshot, foreignWithdrawals] = await Promise.all([
        foreignScheduler.inspect(),
        foreignScheduler.listPendingWithdrawals()
      ]);
      if (foreignSnapshot.reservations.length > 0
        || foreignSnapshot.queues.some((entry) => entry.pending.length > 0)
        || foreignWithdrawals.length > 0) {
        const error = new ImagegenProductionCoordinatorError(
          'IMAGEGEN_ACCOUNT_SWITCH_RECOVERY_REQUIRED',
          '另一个 Codex 账号仍有持久 ImageGen claim；请切回原账号完成恢复或隔离',
          {
            currentAccountIdentityHash: account.accountIdentityHash,
            blockedAccountIdentityHash: match[1]
          }
        );
        error.protectedRecovery = true;
        throw error;
      }
    }
    let scheduler = schedulers.get(account.accountIdentityHash);
    if (scheduler) return reconcileSchedulerRuntime(scheduler, account);
    scheduler = requireScheduler(await openScheduler({
      applicationStateRoot: stateRoot,
      accountIdentityHash: account.accountIdentityHash,
      initialRuntimeGeneration: account.runtimeGeneration
    }));
    schedulers.set(account.accountIdentityHash, scheduler);
    return reconcileSchedulerRuntime(scheduler, account);
  };

  const claimFenceFromIdentity = (identity) => normalizeClaimFenceV1({
    projectId: identity.projectId,
    lane: identity.lane,
    executionId: identity.executionId,
    slot: identity.slot,
    claimId: identity.claimId,
    nonce: identity.nonce,
    fenceEpoch: identity.fenceEpoch,
    runtimeGeneration: identity.runtimeGeneration
  });

  const rehydrateSchedulerClaims = async ({
    client,
    accountContext,
    scheduler,
    snapshot
  }) => {
    for (const admission of snapshot.projectAdmissions ?? []) {
      if (admission.state === 'open' && await projectGateOpen(admission.projectId)) {
        projectClaimingStates.delete(admission.projectId);
      } else {
        projectClaimingStates.set(
          admission.projectId,
          admission.state === 'open' ? 'project_integrity_blocked' : admission.state
        );
      }
    }
    const withdrawals = typeof scheduler.listPendingWithdrawals === 'function'
      ? await scheduler.listPendingWithdrawals()
      : [];
    const candidates = [
      ...snapshot.reservations.map((entry) => ({ kind: 'reservation', identity: entry.identity })),
      ...snapshot.queues.flatMap((queue) => queue.pending.map((entry) => ({
        kind: 'pending', identity: entry.identity
      }))),
      ...withdrawals.flatMap((entry) => entry.identities.map((identity) => ({
        kind: 'withdrawn', identity, withdrawal: entry
      })))
    ].filter(({ identity }) => !claims.has(claimKey(identity)));
    const groups = new Map();
    for (const candidate of candidates) {
      const identity = candidate.identity;
      const recoveryRuntimeGeneration = candidate.kind === 'withdrawn'
        && candidate.withdrawal?.kind === 'runtime_generation_switch'
        ? candidate.withdrawal.previousState
        : snapshot.runtimeGeneration;
      if (identity.runtimeGeneration !== recoveryRuntimeGeneration) {
        throw new ImagegenProductionCoordinatorError(
          'RUNTIME_GENERATION_RECOVERY_CONFLICT',
          '持久 claim 的 runtime generation 与 scheduler 权威状态不一致'
        );
      }
      const key = JSON.stringify([
        identity.projectId,
        identity.projectRootIdentity,
        identity.lane,
        identity.executionId
      ]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(candidate);
    }
    for (const group of groups.values()) {
      const port = ports.get(group[0].identity.lane);
      if (typeof port?.rehydrateExecution !== 'function'
        || typeof port?.rehydrateClaim !== 'function') {
        throw new ImagegenProductionCoordinatorError(
          'IMAGEGEN_LANE_REHYDRATION_UNAVAILABLE',
          `${group[0].identity.lane} lane 无法重建持久 claim`
        );
      }
      const identities = group.map(({ identity }) => identity);
      const execution = normalizeExecution(await port.rehydrateExecution({ identities }), port.lane);
      const executionKey = `recovery\0${port.lane}\0${execution.projectId}\0${execution.executionId}`;
      executionController.register({
        executionKey,
        port,
        execution,
        nowMs: readNow().getTime()
      });
      executionController.reconcileFailedClaiming({
        executionKey,
        ownedSlots: new Set(identities.map((identity) => identity.slot)),
        hasOwnedClaims: true
      });
      for (const candidate of group) {
        const fence = claimFenceFromIdentity(candidate.identity);
        const localClaim = normalizeClaimResult(await port.rehydrateClaim({
          execution,
          claimFence: fence
        }), fence);
        if (localClaim.done === true && localClaim.recoveryState !== 'terminal') {
          throw new ImagegenProductionCoordinatorError(
            'IMAGEGEN_LOCAL_CLAIM_REHYDRATION_CONFLICT',
            'scheduler 持久 claim 在本地 pooled worker 中不存在'
          );
        }
        const claim = localClaim.done === true
          ? Object.freeze({
              done: true,
              recoveryState: 'terminal',
              queueItemKey: safeText(
                localClaim.queueItemKey,
                'rehydrated terminal claim.queueItemKey',
                2048
              ),
              claimFence: fence
            })
          : localClaim;
        const generatedImagesRoot = canonicalDirectory(
          await resolveGeneratedImagesRoot({ client, accountContext, execution, claim }),
          'generatedImagesRoot'
        );
        if (typeof accountContext.codexHome !== 'string') {
          throw new ImagegenProductionCoordinatorError(
            'CODEX_HOME_UNAVAILABLE',
            '不能为持久 claim 重建 Codex session 根'
          );
        }
        const staging = await workspace.prepareClaimStaging({
          projectId: fence.projectId,
          lane: fence.lane,
          executionId: fence.executionId,
          claimId: fence.claimId
        });
        const identity = Object.freeze({
          ...fence,
          projectRootIdentity: execution.projectRootIdentity
        });
        const journal = createJournal({
          journalFile: join(execution.projectStateRoot, JOURNAL_FILENAME[fence.lane]),
          projectId: fence.projectId,
          projectRootIdentity: execution.projectRootIdentity,
          lane: fence.lane
        });
        const receipt = createReceipt({
          receiptFile: join(staging.stagingPath, 'invocation-receipt.v1.json'),
          generatedImagesRoot
        });
        const [storedClaim, storedReceipt] = await Promise.all([
          journal.inspect(fence),
          receipt.readSnapshot()
        ]);
        if (storedClaim.queueItemKey !== claim.queueItemKey
          || claimKey({
            ...storedReceipt,
            projectRootIdentity: storedReceipt.projectRootIdentity
          }) !== claimKey(identity)) {
          throw new ImagegenProductionCoordinatorError(
            'IMAGEGEN_PERSISTED_AUTHORITY_REHYDRATION_CONFLICT',
            '持久 scheduler、claim journal 与 invocation receipt 身份不一致'
          );
        }
        let staged = null;
        let stagingError = null;
        if (claim.done !== true) {
          try {
            staged = await stageInputs({ execution, claim, fence });
          } catch (error) {
            stagingError = safeError(error);
          }
        }
        claims.set(claimKey(candidate.identity), {
          port,
          execution,
          executionKey,
          accountIdentityHash: accountContext.accountIdentityHash,
          claim,
          fence,
          identity,
          preparationState: claim.done === true
            ? 'protected_recovery'
            : candidate.kind === 'pending'
            ? 'scheduler_queued'
            : candidate.kind === 'withdrawn'
              ? 'withdrawn_recovery'
              : 'protected_recovery',
          staged,
          authorities: Object.freeze({ journal, receipt, identity }),
          generatedImagesRoot,
          sessionRoots: Object.freeze([
            join(accountContext.codexHome, 'sessions'),
            join(accountContext.codexHome, 'archived_sessions')
          ]),
          preparationError: stagingError,
          rehydrated: true
        });
      }
    }
    for (const withdrawal of withdrawals) {
      await retireWithdrawnPendingClaims({
        scheduler,
        result: {
          operationId: withdrawal.operationId,
          removedPendingClaims: withdrawal.identities
        },
        state: withdrawal.nextState
      });
    }
  };

  const claimSlot = async ({
    port,
    execution,
    executionKey,
    slot,
    client,
    pinAdapter,
    accountContext,
    scheduler
  }) => {
    if (closed) {
      throw new ImagegenProductionCoordinatorError(
        'IMAGEGEN_COORDINATOR_CLOSED',
        'ImageGen production coordinator is closed to new claims'
      );
    }
    if (!projectClaimingOpen(execution.projectId)
      || !await projectGateOpen(execution.projectId)) {
      const result = Object.freeze({
        done: true,
        controlled: true,
        reason: projectClaimingOpen(execution.projectId)
          ? 'project_integrity_blocked'
          : projectClaimingState(execution.projectId)
      });
      await finishExecutionSlot({
        port,
        execution,
        executionKey,
        slot,
        result
      });
      return result;
    }
    // Validate the optional UI-protection adapter immediately before every
    // local claim. Business ownership remains fenced by the complete claim
    // identity below; runtimes without a pin RPC must still be admitted.
    requirePinAdapter(pinAdapter ?? createPinAdapter(client, accountContext));
    const claimId = safeText(createClaimId(), 'claimId');
    const nonce = safeText(createNonce(), 'nonce');
    if (claimId === nonce) {
      throw new ImagegenProductionCoordinatorError(
        'IMAGEGEN_CLAIM_IDENTITY_FACTORY_CONFLICT',
        'claimId 与 nonce 工厂返回了相同身份值'
      );
    }
    const fence = normalizeClaimFenceV1({
      projectId: execution.projectId,
      lane: port.lane,
      executionId: execution.executionId,
      slot,
      claimId,
      nonce,
      fenceEpoch: 0,
      runtimeGeneration: accountContext.runtimeGeneration
    });
    const identity = Object.freeze({
      ...fence,
      projectRootIdentity: execution.projectRootIdentity,
      threadId: null,
      turnId: null,
      itemId: null
    });
    const key = claimKey(identity);
    if (claims.has(key)) {
      throw new ImagegenProductionCoordinatorError(
        'IMAGEGEN_CLAIM_OWNER_CONFLICT',
        '同一完整 claim fence 已由另一个协调记录持有'
      );
    }
    const record = {
      port,
      execution,
      executionKey,
      accountIdentityHash: accountContext.accountIdentityHash,
      claim: null,
      fence,
      identity,
      preparationState: 'claiming_local',
      staged: null,
      authorities: null,
      generatedImagesRoot: null,
      sessionRoots: null,
      preparationError: null
    };
    claims.set(key, record);
    let claim;
    try {
      claim = normalizeClaimResult(await port.claimNext({
        execution,
        slot,
        claimFence: fence
      }), fence);
    } catch (error) {
      record.preparationState = 'protected_recovery';
      record.preparationError = safeError(error);
      error.protectedRecovery = true;
      error.claimIdentity = identity;
      throw error;
    }
    if (claim.done === true) {
      claims.delete(key);
      await finishExecutionSlot({ port, execution, executionKey, slot, result: claim });
      return claim;
    }
    record.claim = claim;
    record.preparationState = 'local_claimed';
    try {
      const staged = await stageInputs({ execution, claim, fence });
      const generatedImagesRoot = canonicalDirectory(
        await resolveGeneratedImagesRoot({ client, accountContext, execution, claim }),
        'generatedImagesRoot'
      );
      if (typeof accountContext.codexHome !== 'string') {
        throw new ImagegenProductionCoordinatorError(
          'CODEX_HOME_UNAVAILABLE',
          '不能从同一账号 admission 证明 Codex session 根'
        );
      }
      const codexHome = canonicalDirectory(accountContext.codexHome, 'CODEX_HOME');
      const sessionRoots = Object.freeze([
        join(codexHome, 'sessions'),
        join(codexHome, 'archived_sessions')
      ]);
      const authorities = await initializeAuthorities({
        execution,
        claim,
        fence,
        staged,
        generatedImagesRoot
      });
      Object.assign(record, {
        staged,
        authorities,
        generatedImagesRoot,
        sessionRoots,
        preparationState: 'authority_initialized'
      });
      await scheduler.enqueue(identity);
      record.preparationState = 'scheduler_queued';
    } catch (error) {
      record.preparationState = 'protected_recovery';
      record.preparationError = safeError(error);
      error.protectedRecovery = true;
      error.claimIdentity = identity;
      throw error;
    }
    return Object.freeze({ done: false, queued: true, claimFence: fence });
  };

  const beginAction = async ({ port, action, client, pinAdapter, accountContext, scheduler }) => {
    if (closed) return;
    if ([...claims.values()].some((record) => record.rehydrated === true
      && record.fence.projectId === action.projectId)) return;
    if (!await projectGateOpen(action.projectId)) return;
    if (projectClaimingState(action.projectId) === 'cancelled') {
      const reopened = await scheduler.setProjectAdmission({
        projectId: action.projectId,
        state: 'open',
        operationId: `new-action:${port.lane}:${action.actionKey ?? action.projectId}`,
        runtimeGeneration: accountContext.runtimeGeneration
      });
      if (!await projectGateOpen(action.projectId)) {
        const blocked = await scheduler.setProjectAdmission({
          projectId: action.projectId,
          state: 'project_integrity_blocked',
          operationId: `gate-race:${port.lane}:${action.actionKey ?? action.projectId}`,
          runtimeGeneration: accountContext.runtimeGeneration
        });
        setProjectClaimingState({
          projectId: action.projectId,
          state: 'project_integrity_blocked'
        });
        await retireWithdrawnPendingClaims({
          scheduler,
          result: blocked,
          state: 'project_integrity_blocked'
        });
        return;
      }
      projectClaimingStates.delete(action.projectId);
      routeGrants(reopened.grants, scheduler, accountContext);
    }
    if (!projectClaimingOpen(action.projectId) || !await projectGateOpen(action.projectId)) return;
    const key = actionKey(port.lane, action);
    if (executionController.has(key)) return;
    const execution = normalizeExecution(await port.beginExecution(action), port.lane);
    executionController.register({
      executionKey: key,
      port,
      execution,
      nowMs: readNow().getTime()
    });
    try {
      for (let slot = 1; slot <= execution.workerCount; slot += 1) {
        await claimSlot({
          port,
          execution,
          executionKey: key,
          slot,
          client,
          pinAdapter,
          accountContext,
          scheduler
        });
      }
    } catch (error) {
      const ownedClaims = [...claims.values()].filter((record) => record.execution === execution);
      const ownedSlots = new Set(ownedClaims.map((record) => record.fence.slot));
      const releaseSlot = executionController.reconcileFailedClaiming({
        executionKey: key,
        ownedSlots,
        hasOwnedClaims: ownedClaims.length > 0
      });
      if (releaseSlot !== null) {
        try {
          await finishExecutionSlot({
            port,
            execution,
            executionKey: key,
            slot: releaseSlot,
            result: Object.freeze({ done: true, failedBeforeClaim: true })
          });
        } catch (releaseError) {
          error.protectedRecovery = true;
          error.executionReleaseError = safeError(releaseError);
        }
      }
      throw error;
    }
  };

  const grantController = createImagegenProductionGrantController({
    manager,
    workspaceRoot: workspace.workspaceRoot,
    managedCodexThreadStartCoordinator,
    runAppServerAttempt,
    createPinAdapter,
    readTrustedTerminalOutcome,
    readNow,
    isClosed: () => closed,
    setLastError: (value) => { lastError = value; },
    setLastWarning: (value) => { lastWarning = value; },
    findClaim: (key) => claims.get(key),
    listClaims: () => [...claims.values()],
    removeClaim: (key) => claims.delete(key),
    finishExecutionSlot,
    claimNext: (options) => claimSlot(options),
    shouldClaimNext: (record) => record.rehydrated !== true
      && projectClaimingOpen(record.fence.projectId),
    verifyProjectGateInTransaction
  });
  const { routeGrants } = grantController;

  const setProjectClaimingState = ({ projectId, state }) => {
    if (typeof projectId !== 'string' || !projectId
      || !['open', 'pausing', 'paused', 'cancelling', 'cancelled',
        'project_integrity_blocked'].includes(state)) {
      throw new TypeError('project claiming state is invalid');
    }
    if (state === 'open') projectClaimingStates.delete(projectId);
    else projectClaimingStates.set(projectId, state);
    return state;
  };

  const retireWithdrawnPendingClaims = async ({ scheduler, result, state }) => {
    if (!Array.isArray(result.removedPendingClaims)
      || result.removedPendingClaims.length === 0) return;
    if (typeof scheduler.listPendingWithdrawals === 'function') {
      const pendingWithdrawals = await scheduler.listPendingWithdrawals();
      if (!pendingWithdrawals.some((withdrawal) => withdrawal.operationId === result.operationId)) {
        return;
      }
    }
    for (const identity of result.removedPendingClaims) {
      const key = claimKey(identity);
      const record = claims.get(key);
      if (!record) {
        throw new ImagegenProductionCoordinatorError(
          'IMAGEGEN_WITHDRAWN_CLAIM_RECOVERY_REQUIRED',
          'scheduler 已撤回 pending claim，但当前进程尚未重建其本地权威记录',
          { identity }
        );
      }
      if (record.withdrawalSettled !== true && record.claim !== null
        && record.claim.done !== true) {
        await record.port.settleIsolated({
          execution: record.execution,
          slot: record.fence.slot,
          claimFence: record.fence,
          errorCode: state === 'project_integrity_blocked'
            ? 'PROJECT_INTEGRITY_BLOCKED_BEFORE_DISPATCH'
            : 'CANCELLED_BEFORE_IMAGEGEN'
        });
        record.withdrawalSettled = true;
      }
      if (record.authorities !== null && record.withdrawalAuthoritiesRetired !== true) {
        const observedAt = readNow().toISOString();
        const reasonCode = state === 'project_integrity_blocked'
          ? 'PROJECT_INTEGRITY_GATE_ACTIVE'
          : 'CANCELLED_BEFORE_IMAGEGEN';
        const message = state === 'project_integrity_blocked'
          ? '项目正式状态阻断发生在 ImageGen 派发前；pending claim 已安全退休。'
          : '取消发生在 ImageGen 派发前；pending claim 已安全退休且不会自动重试。';
        await record.authorities.journal.retire(record.fence, {
          reasonCode,
          message,
          observedAt
        });
        await record.authorities.receipt.retire({
          identity: record.authorities.identity,
          reasonCode,
          message
        });
        record.withdrawalAuthoritiesRetired = true;
      }
      await finishExecutionSlot({
        port: record.port,
        execution: record.execution,
        executionKey: record.executionKey,
        slot: record.fence.slot,
        result: Object.freeze({ done: true, withdrawn: true, state })
      });
      claims.delete(key);
    }
    await scheduler.acknowledgeWithdrawal({ operationId: result.operationId });
  };

  const setProjectAdmission = async ({
    projectId,
    state,
    operationId,
    generationControlFence = null,
    expectedAccountIdentityHash = null,
    expectedRuntimeGeneration = null,
    deferActivation = false
  } = {}) => {
    if (deferActivation !== false && !(deferActivation === true && state === 'open')) {
      throw new TypeError('deferActivation is supported only while reopening a project');
    }
    if (!deferActivation && state !== 'open') {
      setProjectClaimingState({ projectId, state });
    }
    try {
      return await manager.withAccountScopedClientAdmission(async (_client, rawAccountContext) => {
        const accountContext = normalizeAccountContext(rawAccountContext);
        if ((expectedAccountIdentityHash !== null
          && accountContext.accountIdentityHash !== expectedAccountIdentityHash)
          || (expectedRuntimeGeneration !== null
            && accountContext.runtimeGeneration !== expectedRuntimeGeneration)) {
          throw new ImagegenProductionCoordinatorError(
            'IMAGEGEN_PROJECT_ADMISSION_ACCOUNT_MISMATCH',
            '项目 admission 请求与当前账号或 App Server runtime 不一致'
          );
        }
        const scheduler = await schedulerFor(accountContext);
        const result = await scheduler.setProjectAdmission({
          operationId,
          projectId,
          runtimeGeneration: accountContext.runtimeGeneration,
          state,
          ...(generationControlFence === null ? {} : { generationControlFence })
        });
        await retireWithdrawnPendingClaims({ scheduler, result, state });
        if (!deferActivation) {
          setProjectClaimingState({ projectId, state: result.status });
        }
        if (!deferActivation) routeGrants(result.grants, scheduler, accountContext);
        if (state === 'open' && !deferActivation) {
          const snapshot = await scheduler.inspect();
          routeGrants(snapshot.reservations
            .filter((entry) => entry.identity.projectId === projectId
              && entry.identity.threadId === null
              && claims.get(claimKey(entry.identity))?.preparationState === 'scheduler_queued')
            .map((entry) => Object.freeze({
              reservationToken: entry.reservationToken,
              identity: entry.identity
            })), scheduler, accountContext);
        }
        return result;
      });
    } catch (error) {
      // A failed close remains closed in memory. A failed reopen also remains
      // closed until scheduler persistence has authoritatively accepted it.
      const authoritativeAdmissionState = generationControlFence !== null
        && PROJECT_ADMISSION_SET.has(error?.details?.currentAdmissionState)
        ? error.details.currentAdmissionState
        : null;
      if (!deferActivation && authoritativeAdmissionState !== null) {
        setProjectClaimingState({
          projectId,
          state: authoritativeAdmissionState
        });
      } else if (state === 'open' && !deferActivation) {
        projectClaimingStates.set(projectId, 'paused');
      }
      throw error;
    }
  };

  const listProjectClaims = ({ projectId, executionId = null, lane = null } = {}) => Object.freeze(
    [
      ...[...claims.values()].map((record) => [record, false]),
      ...[...retainedRecoveryClaims.values()].map((record) => [record, true])
    ].filter(([record]) => record.fence.projectId === projectId
      && (executionId === null || record.fence.executionId === executionId)
      && (lane === null || record.fence.lane === lane)).map(([record, retained]) => Object.freeze({
      fullFence: Object.freeze({
        accountIdentityHash: record.accountIdentityHash,
        ...record.authorities?.identity
      }),
      fence: record.fence,
      identity: record.identity,
      execution: record.execution,
      claim: record.claim,
      port: record.port,
      generatedImagesRoot: record.generatedImagesRoot,
      sessionRoots: record.sessionRoots,
      preparationState: record.preparationState,
      authorities: record.authorities,
      retained
    }))
  );

  const releaseRecoveryClaim = async ({ fullFence: rawFence, state } = {}) => {
    const fullFence = normalizeRecoveryFenceV1(rawFence);
    const identityKey = claimKey(fullFence);
    const record = claims.get(identityKey) ?? retainedRecoveryClaims.get(identityKey) ?? null;
    const result = await manager.withAccountScopedClientAdmission(async (_client, rawAccountContext) => {
      const accountContext = normalizeAccountContext(rawAccountContext);
      if (accountContext.accountIdentityHash !== fullFence.accountIdentityHash) {
        throw new ImagegenProductionCoordinatorError(
          'IMAGEGEN_RECOVERY_ACCOUNT_MISMATCH',
          '恢复释放请求不属于当前账号'
        );
      }
      const scheduler = await schedulerFor(accountContext);
      const snapshot = await scheduler.inspect();
      const pending = snapshot.queues.flatMap((queue) => queue.pending)
        .find((entry) => claimKey(entry.identity) === identityKey) ?? null;
      if (pending !== null) {
        const withdrawn = await scheduler.withdrawPendingClaim({
          operationId: `recovery-withdraw:${fullFence.claimId}:${state}`,
          identity: pending.identity
        });
        await scheduler.acknowledgeWithdrawal({ operationId: withdrawn.operationId });
        return Object.freeze({ released: true, grants: [] });
      }
      const reservation = snapshot.reservations.find(
        (entry) => claimKey(entry.identity) === identityKey
      ) ?? null;
      if (reservation === null) return Object.freeze({ released: false, grants: [] });
      if (reservation.identity.threadId === null) {
        const aborted = await scheduler.abortUnboundReservation({
          reservationToken: reservation.reservationToken,
          admissionIdentity: reservation.identity,
          reasonCode: `RECOVERY_${String(state).toUpperCase()}`.slice(0, 128)
        });
        return Object.freeze({ released: true, grants: aborted.grants });
      }
      const outcome = state === 'completed'
        ? 'provider_success'
        : state === 'project_integrity_blocked'
          ? 'project_failure'
          : state === 'integrity_blocked'
            ? 'project_failure'
            : 'uncertain_failure';
      const settled = await scheduler.settleReservation({
        reservationToken: reservation.reservationToken,
        identity: reservation.identity,
        outcome
      });
      return Object.freeze({ released: true, grants: settled.grants });
    });
    if (record !== null && claims.has(identityKey)) {
      claims.delete(identityKey);
      await finishExecutionSlot({
        port: record.port,
        execution: record.execution,
        executionKey: record.executionKey,
        slot: record.fence.slot,
        result: Object.freeze({ done: true, recoveryState: state })
      });
    }
    if (record !== null && ['integrity_blocked', 'project_integrity_blocked'].includes(state)) {
      retainedRecoveryClaims.set(identityKey, record);
    } else {
      retainedRecoveryClaims.delete(identityKey);
    }
    if (result.grants.length > 0) {
      await manager.withAccountScopedClientAdmission(async (_client, rawAccountContext) => {
        const accountContext = normalizeAccountContext(rawAccountContext);
        const scheduler = await schedulerFor(accountContext);
        routeGrants(result.grants, scheduler, accountContext);
      });
    }
    return result.released;
  };

  const pollOnceInternal = async () => manager.withAccountScopedClientAdmission(
    async (client, rawAccountContext) => {
      if (closed) return Object.freeze({ status: 'closed' });
      const accountContext = normalizeAccountContext(rawAccountContext);
      const pinAdapter = requirePinAdapter(createPinAdapter(client, accountContext));
      await workspace.prepare();
      const scheduler = await schedulerFor(accountContext);
      let snapshot = await scheduler.inspect();
      await rehydrateSchedulerClaims({ client, accountContext, scheduler, snapshot });
      snapshot = await scheduler.inspect();
      const known = new Set(claims.keys());
      const unknownLive = [
        ...snapshot.reservations.map((entry) => entry.identity),
        ...snapshot.queues.flatMap((queue) => queue.pending.map((entry) => entry.identity))
      ].find((identity) => !known.has(claimKey(identity)));
      if (unknownLive) {
        const error = new ImagegenProductionCoordinatorError(
          'IMAGEGEN_SCHEDULER_RECOVERY_REQUIRED',
          'scheduler 存在重启前的 claim；已阻止新领取并等待统一恢复',
          { identity: unknownLive }
        );
        error.protectedRecovery = true;
        throw error;
      }
      const leaseRenewalNowMs = readNow().getTime();
      await executionController.maintain(leaseRenewalNowMs);
      if (snapshot.runtimeGeneration !== accountContext.runtimeGeneration) {
        lastPollAt = readNow().toISOString();
        lastError = null;
        return Object.freeze({
          status: 'runtime_recovery_required',
          actions: 0,
          grants: 0,
          accountIdentityHash: accountContext.accountIdentityHash,
          runtimeGeneration: snapshot.runtimeGeneration,
          nextRuntimeGeneration: accountContext.runtimeGeneration
        });
      }
      let actionCount = 0;
      for (const lane of LANES) {
        const port = ports.get(lane);
        const actions = await port.listPendingExecutions();
        if (!Array.isArray(actions) || actions.length > MAX_ACTIONS_PER_POLL) {
          throw new TypeError(`${lane} listPendingExecutions returned an invalid action list`);
        }
        for (const action of actions) {
          actionCount += 1;
          const key = actionKey(lane, action);
          if (actionFlights.has(key) || executionController.has(key)) continue;
          const operation = beginAction({
            port,
            action,
            client,
            pinAdapter,
            accountContext,
            scheduler
          }).finally(() => {
            if (actionFlights.get(key) === operation) actionFlights.delete(key);
          });
          actionFlights.set(key, operation);
          await operation;
        }
      }
      if (closed) return Object.freeze({ status: 'closed' });
      const dispatched = await scheduler.dispatch({
        runtimeGeneration: accountContext.runtimeGeneration
      });
      routeGrants(dispatched.grants, scheduler, accountContext);
      lastPollAt = readNow().toISOString();
      lastError = null;
      lastWarning = null;
      return Object.freeze({
        status: dispatched.status,
        actions: actionCount,
        grants: dispatched.grants.length,
        accountIdentityHash: accountContext.accountIdentityHash,
        runtimeGeneration: accountContext.runtimeGeneration
      });
    }
  );

  const pollOnce = () => {
    if (closed) return Promise.resolve(Object.freeze({ status: 'closed' }));
    if (pollFlight) return pollFlight;
    pollFlight = pollOnceInternal().catch((error) => {
      lastError = safeError(error);
      return Object.freeze({ status: 'blocked', error: lastError });
    }).finally(() => {
      pollFlight = null;
    });
    return pollFlight;
  };

  const start = async () => {
    if (closed) throw new ImagegenProductionCoordinatorError(
      'IMAGEGEN_COORDINATOR_CLOSED',
      'ImageGen production coordinator is closed'
    );
    if (timer === null) {
      timer = setTimer(() => { void pollOnce(); }, pollIntervalMs);
      timer?.unref?.();
    }
    return pollOnce();
  };

  const shutdown = async () => {
    if (closed) return;
    closed = true;
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    await pollFlight?.catch(() => {});
    // Do not await long-running App Server attempts or synthesize a terminal
    // outcome. Exact reservations, ClaimFence journals, and receipts remain
    // recovery-owned. A flight that already has a trusted terminal outcome may
    // finish only that claim's deterministic commit; the closed gates prevent
    // replacement grants, next claims, or another dispatch from starting.
    await Promise.allSettled([...actionFlights.values()]);
  };

  const inspect = () => Object.freeze({
    version: 1,
    started: timer !== null,
    closed,
    lastPollAt,
    lastError,
    lastWarning,
    orphanedGrant: grantController.snapshot().orphanedGrant,
    claims: claims.size,
    ...executionController.snapshot(),
    activeGrants: grantController.snapshot().activeGrants,
    accounts: Object.freeze([...schedulers.keys()].sort()),
    projectClaimingStates: Object.freeze(Object.fromEntries(projectClaimingStates)),
    lanes: LANES
  });

  const hasActivity = () => claims.size > 0
    || executionController.hasActivity()
    || grantController.hasActivity()
    || actionFlights.size > 0;

  return Object.freeze({
    start,
    pollOnce,
    shutdown,
    inspect,
    hasActivity,
    interruptProject: grantController.interruptProject,
    listProjectClaims,
    releaseRecoveryClaim,
    setProjectAdmission,
    setProjectClaimingState,
    lanes: LANES
  });
};
