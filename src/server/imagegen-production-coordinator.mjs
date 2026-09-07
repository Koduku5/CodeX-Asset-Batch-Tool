import { createHash, randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { normalizeClaimFenceV1 } from '../../engine/scripts/lib/imagegen-claim-contract.mjs';
import {
  normalizeRecoveryFenceV1,
  recoveryFenceV1Equals
} from './imagegen-recovery/contracts.mjs';
import { readTrustedImagegenTerminalOutcome } from './imagegen-app-server-attempt.mjs';
import { openImagegenGlobalScheduler } from './imagegen-global-scheduler.mjs';
import { PROJECT_ADMISSION_SET } from './imagegen-global-scheduler-contract.mjs';
import { createImagegenInvocationReceiptStore } from './imagegen-invocation-receipt-store.mjs';
import {
  QUARANTINE_REASON_CODES,
  createQuarantinedResult,
  quarantinedResultSha256,
  quarantineReasonRequiresProjectBlock,
  validateQuarantinedResult
} from './builtin-generation/quarantined-result-contract.mjs';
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
  createImagegenDirectedRetryController
} from './imagegen-directed-retry-controller.mjs';
import {
  directedRetryRuntimeSuccessorFence
} from './imagegen-directed-retry-runtime-successor.mjs';
import {
  createQuarantinedRecoveryAcknowledgement
} from './imagegen-production-quarantine-acknowledgement.mjs';
import {
  reconcileQuarantineUpgradeDuringRehydration
} from './imagegen-production-quarantine-upgrade-recovery.mjs';
import {
  DEFAULT_EXECUTION_RENEW_INTERVAL_MS,
  DEFAULT_POLL_INTERVAL_MS,
  ImagegenProductionCoordinatorError,
  JOURNAL_FILENAME,
  LANES,
  MAX_ACTIONS_PER_POLL,
  SHA256,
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

const canonicalJson = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(
      (key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`
    ).join(',')}}`;
  }
  return JSON.stringify(value);
};

const invocationReceiptSha256 = (receipt) => createHash('sha256')
  .update(canonicalJson(receipt))
  .digest('hex');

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
    && (typeof projectIntegrityGate.readProjectGate !== 'function'
      || typeof projectIntegrityGate.withProjectIntegrityClear !== 'function'
      || typeof projectIntegrityGate.blockProject !== 'function')) {
    throw new TypeError(
      'projectIntegrityGate must expose readProjectGate, withProjectIntegrityClear, and blockProject'
    );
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
  const unpersistedProjectIntegrityBlocks = new Set();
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
  const protectedRecoveryError = () => [...claims.values()]
    .find((record) => record.preparationState === 'protected_recovery')
    ?.preparationError ?? null;
  const projectGateOpen = async (projectId) => projectIntegrityGate === null
    || !await projectIntegrityGate.readProjectGate({ projectId });
  const assertLocalProjectIntegrityClear = (projectId) => {
    if (projectClaimingState(projectId) !== 'project_integrity_blocked'
      && !unpersistedProjectIntegrityBlocks.has(projectId)) return;
    throw new ImagegenProductionCoordinatorError(
      'PROJECT_INTEGRITY_GATE_ACTIVE',
      '项目正式状态已在当前进程安全阻断，当前结果不得进入正式输出'
    );
  };
  const projectIntegrityReason = (error) => {
    const reasonCode = typeof error?.reasonCode === 'string'
      ? error.reasonCode
      : error?.code;
    if (typeof reasonCode !== 'string'
      || !QUARANTINE_REASON_CODES.includes(reasonCode)
      || !quarantineReasonRequiresProjectBlock(reasonCode)) return null;
    return reasonCode;
  };

  const createProjectIntegrityBlocker = ({
    record,
    error,
    receipt,
    boundIdentity,
    diagnostic = null
  }) => {
    const reasonCode = diagnostic?.reasonCode ?? projectIntegrityReason(error);
    if (reasonCode === null) return null;
    const observedAt = diagnostic?.observedAt ?? readNow().toISOString();
    const message = diagnostic?.message ?? String(error?.message ?? reasonCode)
      .replace(/[\u0000-\u001f\u007f]/gu, ' ')
      .slice(0, 4096);
    const hasImage = typeof receipt?.savedPath === 'string'
      && SHA256.test(receipt?.pngSha256);
    const quarantinedResult = createQuarantinedResult({
      claimId: record.fence.claimId,
      executionId: record.fence.executionId,
      lane: record.fence.lane,
      assetKey: record.claim.queueItemKey,
      reasonCode,
      message: message.slice(0, 500),
      generatedImagePath: hasImage ? receipt.savedPath : null,
      pngSha256: hasImage ? receipt.pngSha256 : null,
      threadId: boundIdentity?.threadId ?? receipt?.threadId ?? null,
      turnId: boundIdentity?.turnId ?? receipt?.turnId ?? null,
      itemId: boundIdentity?.itemId ?? receipt?.itemId ?? null,
      createdAt: observedAt
    });
    return Object.freeze({
      fullFence: normalizeRecoveryFenceV1({
        accountIdentityHash: record.accountIdentityHash,
        projectRootIdentity: record.execution.projectRootIdentity,
        ...record.fence
      }),
      reasonCode,
      quarantinedResult
    });
  };

  const failStopProjectIntegrity = (projectId) => {
    unpersistedProjectIntegrityBlocks.add(projectId);
    setProjectClaimingState({ projectId, state: 'project_integrity_blocked' });
  };

  const persistProjectClaimDiagnostic = async (record, blocker) => {
    const { reasonCode, quarantinedResult } = blocker;
    let blockedClaim = await record.authorities.journal.inspect(record.fence);
    if (blockedClaim?.state?.overlay === null) {
      blockedClaim = await record.authorities.journal.applyOverlay(
        record.fence,
        'integrity_blocked',
        {
          reasonCode,
          message: quarantinedResult.message,
          observedAt: quarantinedResult.createdAt
        }
      );
    }
    if (blockedClaim?.state?.overlay !== 'integrity_blocked'
      || blockedClaim?.overlayDiagnostic?.reasonCode !== reasonCode) {
      throw new ImagegenProductionCoordinatorError(
        'IMAGEGEN_PROJECT_CLAIM_DIAGNOSTIC_CONFLICT',
        '正式状态冲突无法绑定到当前 claim 的不可变隔离诊断'
      );
    }
    return blockedClaim;
  };

  const canonicalProjectIntegrityBlocker = async ({
    record,
    error,
    receipt,
    boundIdentity
  }) => {
    const provisional = createProjectIntegrityBlocker({
      record, error, receipt, boundIdentity
    });
    if (provisional === null) return null;
    const blockedClaim = await persistProjectClaimDiagnostic(record, provisional);
    return createProjectIntegrityBlocker({
      record,
      error,
      receipt,
      boundIdentity,
      diagnostic: blockedClaim.overlayDiagnostic
    });
  };

  const blockProjectIntegrity = async ({ record, error, receipt, boundIdentity }) => {
    let blocker = error?.projectIntegrityBlocker
      ?? error?.blocker
      ?? createProjectIntegrityBlocker({ record, error, receipt, boundIdentity });
    if (blocker === null) return false;
    const { projectId } = record.fence;
    failStopProjectIntegrity(projectId);
    if (error?.projectIntegrityBlockPersisted !== true
      && error?.code !== 'PROJECT_INTEGRITY_GATE_PERSISTENCE_FAILED') {
      blocker = await canonicalProjectIntegrityBlocker({
        record, error, receipt, boundIdentity
      });
      if (projectIntegrityGate === null) {
        throw new ImagegenProductionCoordinatorError(
          'PROJECT_INTEGRITY_GATE_REQUIRED',
          '项目正式状态冲突无法写入 server-owned project integrity gate'
        );
      }
      try {
        await projectIntegrityGate.blockProject(blocker);
      } catch (gateError) {
        const durable = typeof projectIntegrityGate.readDurableProjectGate === 'function'
          ? await projectIntegrityGate.readDurableProjectGate({ projectId })
          : await projectIntegrityGate.inspectProjectGate({ projectId }) !== null;
        if (!durable) throw gateError;
      }
    }
    if (error?.code !== 'PROJECT_INTEGRITY_GATE_PERSISTENCE_FAILED') {
      unpersistedProjectIntegrityBlocks.delete(projectId);
    }
    await persistProjectClaimDiagnostic(record, blocker);
    setProjectClaimingState({ projectId, state: 'project_integrity_blocked' });
    return true;
  };

  const withProjectIntegrityClear = (record, accountContext, operation, {
    scheduler,
    reservationToken,
    boundIdentity,
    receipt,
    expectedPngSha256,
    completePublication = async () => undefined,
    onSettlement = () => undefined,
    onPermit = () => undefined
  } = {}) => {
    const { projectId } = record.fence;
    assertLocalProjectIntegrityClear(projectId);
    if (projectIntegrityGate === null
      || typeof projectIntegrityGate.withProjectIntegrityDecision !== 'function') {
      return Promise.reject(new ImagegenProductionCoordinatorError(
        'PROJECT_INTEGRITY_GATE_REQUIRED',
        '正式 ImageGen 落库缺少 server-owned project integrity decision gate'
      ));
    }
    if (!scheduler || typeof scheduler.preparePublicationPermit !== 'function'
      || typeof scheduler.commitPublicationPermit !== 'function'
      || typeof scheduler.failPublicationPermit !== 'function'
      || typeof reservationToken !== 'string' || !SHA256.test(expectedPngSha256)) {
      return Promise.reject(new ImagegenProductionCoordinatorError(
        'IMAGEGEN_SCHEDULER_PUBLICATION_AUTHORITY_REQUIRED',
        '正式 ImageGen 落库缺少 durable scheduler publication permit'
      ));
    }
    let permit = null;
    const exactIdentity = Object.freeze({ ...boundIdentity });
    const receiptSha256 = invocationReceiptSha256(receipt);
    return projectIntegrityGate.withProjectIntegrityDecision({
      projectId,
      decideBlock: async (error) => {
        const provisional = createProjectIntegrityBlocker({
          record,
          error,
          receipt,
          boundIdentity: exactIdentity
        });
        if (provisional === null) return null;
        failStopProjectIntegrity(projectId);
        const blocker = await canonicalProjectIntegrityBlocker({
          record,
          error,
          receipt,
          boundIdentity: exactIdentity
        });
        if (error && typeof error === 'object') error.projectIntegrityBlocker = blocker;
        return blocker;
      },
      afterBlock: async ({ publicationError }) => {
        if (permit === null) return;
        const failed = await scheduler.failPublicationPermit({
          reservationToken,
          identity: exactIdentity,
          permitId: permit.permitId,
          outcome: 'project_failure'
        });
        onSettlement(failed);
        if (publicationError && typeof publicationError === 'object') {
          publicationError.publicationPermitFailed = true;
        }
      }
    }, async () => {
      assertLocalProjectIntegrityClear(projectId);
      const prepared = await scheduler.preparePublicationPermit({
        reservationToken,
        identity: exactIdentity,
        pngSha256: expectedPngSha256,
        receiptSha256
      });
      permit = prepared.permit;
      onPermit(permit);
      const publicationAuthority = Object.freeze({
        ...accountContext,
        publicationPermit: permit
      });
      const result = await operation(publicationAuthority);
      if (result?.pngSha256 !== expectedPngSha256) {
        const error = new ImagegenProductionCoordinatorError(
          'FORMAL_OUTPUT_HASH_CONFLICT',
          '正式落库结果未与 durable publication permit 的 PNG SHA-256 一致'
        );
        error.reasonCode = 'FORMAL_OUTPUT_HASH_CONFLICT';
        error.protectedRecovery = true;
        throw error;
      }
      await completePublication(result);
      const settled = await scheduler.commitPublicationPermit({
        reservationToken,
        identity: exactIdentity,
        permitId: permit.permitId,
        outcome: 'provider_success'
      });
      onSettlement(settled);
      return result;
    });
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

  const quarantinedResultFromStoredAuthorities = ({ claim, receipt, identity }) => {
    const disposition = claim?.integrityDispositions?.at(-1) ?? null;
    const diagnostic = claim?.state?.overlay === 'integrity_blocked'
      ? claim.overlayDiagnostic
      : disposition?.action === 'recheck_quarantined_result'
        || disposition?.action === 'discard_quarantined_result'
        ? disposition.blockedDiagnostic
        : null;
    if (!diagnostic || typeof diagnostic.reasonCode !== 'string'
      || typeof diagnostic.message !== 'string'
      || typeof diagnostic.observedAt !== 'string') {
      throw new ImagegenProductionCoordinatorError(
        'IMAGEGEN_QUARANTINE_REHYDRATION_CONFLICT',
        'released quarantine authority lacks its immutable claim diagnostic'
      );
    }
    return createQuarantinedResult({
      claimId: identity.claimId,
      executionId: identity.executionId,
      lane: identity.lane,
      assetKey: claim.queueItemKey,
      reasonCode: diagnostic.reasonCode,
      message: diagnostic.message.slice(0, 500),
      generatedImagePath: receipt.savedPath,
      pngSha256: receipt.pngSha256,
      threadId: receipt.threadId,
      turnId: receipt.turnId,
      itemId: receipt.itemId,
      createdAt: diagnostic.observedAt
    });
  };

  const exactQuarantinedResultForRecord = (record, value) => {
    const result = validateQuarantinedResult(value);
    if (result.claimId !== record.fence.claimId
      || result.executionId !== record.fence.executionId
      || result.lane !== record.fence.lane
      || result.assetKey !== record.claim.queueItemKey) {
      throw new ImagegenProductionCoordinatorError(
        'IMAGEGEN_QUARANTINE_AUTHORITY_MISMATCH',
        '隔离结果不属于当前完整 ClaimFence 与资产身份'
      );
    }
    if (record.quarantinedResult !== null
      && record.quarantinedResult !== undefined
      && quarantinedResultSha256(record.quarantinedResult)
        !== quarantinedResultSha256(result)) {
      throw new ImagegenProductionCoordinatorError(
        'IMAGEGEN_QUARANTINE_AUTHORITY_MISMATCH',
        '隔离结果与持久 scheduler quarantine authority 不一致'
      );
    }
    return result;
  };

  const assertVerifiedQuarantineDisposition = async (record, quarantinedResult) => {
    const claim = await record.authorities.journal.inspect(record.fence);
    const disposition = claim?.integrityDispositions?.at(-1) ?? null;
    if (claim?.state?.overlay === 'integrity_blocked'
      || disposition?.action !== 'recheck_quarantined_result'
      || disposition.requeue !== false
      || disposition.replacementFence !== null
      || disposition.blockedDiagnostic?.reasonCode !== quarantinedResult.reasonCode
      || disposition.blockedDiagnostic?.observedAt !== quarantinedResult.createdAt
      || String(disposition.blockedDiagnostic?.message).slice(0, 500)
        !== quarantinedResult.message) {
      throw new ImagegenProductionCoordinatorError(
        'IMAGEGEN_QUARANTINE_RECHECK_DISPOSITION_REQUIRED',
        '隔离结果尚未形成 exact、可信且持久的 recheck disposition'
      );
    }
    return claim;
  };

  const rehydrateSchedulerClaims = async ({
    client,
    accountContext,
    scheduler,
    snapshot
  }) => {
    const supersededWithdrawnClaimKeys = new Set();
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
      ...snapshot.reservations.map((entry) => ({
        kind: 'reservation',
        identity: entry.identity,
        reservationToken: entry.reservationToken,
        publicationPermit: entry.publicationPermit ?? null
      })),
      ...snapshot.queues.flatMap((queue) => queue.pending.map((entry) => ({
        kind: 'pending', identity: entry.identity
      }))),
      ...withdrawals.flatMap((entry) => entry.identities.map((identity) => ({
        kind: 'withdrawn', identity, withdrawal: entry
      }))),
      ...(snapshot.releasedReservations ?? []).filter((entry) => (
        entry.quarantineAuthoritySha256 !== null
        || (entry.publicationPermit !== null
          && entry.publicationAcknowledgedAt === null)
      )).map((entry) => ({
        kind: 'released',
        identity: entry.identity,
        reservationToken: entry.reservationToken,
        publicationPermit: entry.publicationPermit,
        publicationAcknowledgedAt: entry.publicationAcknowledgedAt,
        quarantineAuthoritySha256: entry.quarantineAuthoritySha256,
        outcome: entry.outcome
      }))
    ].filter(({ identity }) => {
      const key = claimKey(identity);
      return !claims.has(key) && !retainedRecoveryClaims.has(key);
    });
    const groups = new Map();
    for (const candidate of candidates) {
      const identity = candidate.identity;
      const recoveryRuntimeGeneration = candidate.kind === 'withdrawn'
        && candidate.withdrawal?.kind === 'runtime_generation_switch'
        ? candidate.withdrawal.previousState
        : candidate.kind === 'released'
          ? candidate.identity.runtimeGeneration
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
      for (const rawCandidate of group) {
        let candidate = rawCandidate;
        let fence = claimFenceFromIdentity(candidate.identity);
        const journal = createJournal({
          journalFile: join(execution.projectStateRoot, JOURNAL_FILENAME[fence.lane]),
          projectId: fence.projectId,
          projectRootIdentity: execution.projectRootIdentity,
          lane: fence.lane
        });
        let storedClaim;
        try {
          storedClaim = await journal.inspect(fence);
        } catch (inspectError) {
          if (!['pending', 'withdrawn'].includes(candidate.kind)
            || typeof journal.list !== 'function'
            || typeof journal.migrateDirectedRetryRuntimeGeneration !== 'function') {
            throw inspectError;
          }
          const claimsInJournal = await journal.list();
          const migrationClaims = claimsInJournal.filter((entry) => {
            if (entry?.state?.stableState !== 'claimed' || entry.state.overlay !== null
              || entry.replacementOf === null) return false;
            if (candidate.kind === 'withdrawn') {
              return entry.fence.executionId === fence.executionId
                && entry.fence.slot === fence.slot;
            }
            try {
              const expected = directedRetryRuntimeSuccessorFence(
                entry.fence,
                fence.runtimeGeneration
              );
              return claimKey({
                ...expected,
                projectRootIdentity: execution.projectRootIdentity
              }) === claimKey(candidate.identity);
            } catch {
              return false;
            }
          });
          if (migrationClaims.length !== 1) throw inspectError;
          const sourceClaim = migrationClaims[0];
          if (candidate.kind === 'pending') {
            if (projectIntegrityGate === null) throw inspectError;
            const migrated = await projectIntegrityGate.withProjectIntegrityClear({
              projectId: fence.projectId
            }, () => journal.migrateDirectedRetryRuntimeGeneration(
              sourceClaim.fence,
              fence
            ));
            storedClaim = migrated.replacementClaim;
          } else {
            storedClaim = sourceClaim;
          }
        }
        let localClaim;
        const runtimeWithdrawnRetry = candidate.kind === 'withdrawn'
          && candidate.withdrawal?.kind === 'runtime_generation_switch'
          && storedClaim?.replacementOf?.fence
          && typeof port.activateDirectedRetry === 'function';
        if (runtimeWithdrawnRetry) {
          if (snapshot.runtimeGeneration === fence.runtimeGeneration) {
            throw new ImagegenProductionCoordinatorError(
              'RUNTIME_GENERATION_SWITCH_PENDING',
              '定向重试 successor 必须等待 runtimeGeneration 切换完成'
            );
          }
          if (projectIntegrityGate === null
            || typeof journal.migrateDirectedRetryRuntimeGeneration !== 'function') {
            throw new ImagegenProductionCoordinatorError(
              'IMAGEGEN_DIRECTED_RETRY_RUNTIME_MIGRATION_REQUIRED',
              'withdrawn 定向重试缺少 server-owned successor authority'
            );
          }
          const withdrawnIdentity = candidate.identity;
          const migrationRequired = storedClaim.fence.runtimeGeneration
            !== snapshot.runtimeGeneration;
          const successorFence = migrationRequired
            ? directedRetryRuntimeSuccessorFence(storedClaim.fence, snapshot.runtimeGeneration)
            : storedClaim.fence;
          const successorIdentity = Object.freeze({
            ...successorFence,
            projectRootIdentity: execution.projectRootIdentity,
            threadId: null,
            turnId: null,
            itemId: null
          });
          const successorKey = claimKey(successorIdentity);
          supersededWithdrawnClaimKeys.add(claimKey(withdrawnIdentity));
          if (claims.has(successorKey)) continue;
          await projectIntegrityGate.withProjectIntegrityClear({
            projectId: fence.projectId
          }, async () => {
            await scheduler.enqueue(successorIdentity);
            if (migrationRequired) {
              const migrated = await journal.migrateDirectedRetryRuntimeGeneration(
                storedClaim.fence,
                successorFence
              );
              storedClaim = migrated.replacementClaim;
            }
            localClaim = normalizeClaimResult(await port.rehydrateClaim({
              execution,
              claimFence: successorFence
            }), successorFence);
            if (localClaim.done === true && localClaim.recoveryState === 'absent') {
              localClaim = normalizeClaimResult(await port.activateDirectedRetry({
                execution,
                queueItemKey: storedClaim.queueItemKey,
                previousClaimFence: storedClaim.replacementOf.fence,
                claimFence: successorFence
              }), successorFence);
            }
          });
          candidate = Object.freeze({
            kind: 'pending',
            identity: successorIdentity
          });
          fence = successorFence;
        } else {
          localClaim = normalizeClaimResult(await port.rehydrateClaim({
            execution,
            claimFence: fence
          }), fence);
        }
        if (localClaim.done === true && localClaim.recoveryState === 'absent'
          && candidate.kind === 'pending'
          && storedClaim?.replacementOf?.fence
          && typeof port.activateDirectedRetry === 'function') {
          if (projectIntegrityGate === null) {
            throw new ImagegenProductionCoordinatorError(
              'PROJECT_INTEGRITY_GATE_REQUIRED',
              '持久定向重试恢复缺少 server-owned project integrity gate'
            );
          }
          localClaim = normalizeClaimResult(
            await projectIntegrityGate.withProjectIntegrityClear({
              projectId: fence.projectId
            }, () => port.activateDirectedRetry({
              execution,
              queueItemKey: storedClaim.queueItemKey,
              previousClaimFence: storedClaim.replacementOf.fence,
              claimFence: fence
            })),
            fence
          );
        }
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
        const receipt = createReceipt({
          receiptFile: join(staging.stagingPath, 'invocation-receipt.v1.json'),
          generatedImagesRoot
        });
        if (typeof receipt.initializeClaim === 'function') {
          await receipt.initializeClaim({
            identity,
            promptSha256: storedClaim.promptSha256,
            sourceImageFingerprint: storedClaim.sourceImageFingerprint,
            referenceFingerprints: storedClaim.referenceFingerprints
          });
        }
        const storedReceipt = await receipt.readSnapshot();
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
        ({ candidate, storedClaim } = await reconcileQuarantineUpgradeDuringRehydration({
          candidate,
          fence,
          accountContext,
          projectRootIdentity: execution.projectRootIdentity,
          projectIntegrityGate,
          scheduler,
          journal,
          storedClaim,
          storedReceipt,
          invocationReceiptSha256
        }));
        let rehydratedQuarantinedResult = null;
        if (candidate.kind === 'released') {
          const permit = candidate.publicationPermit;
          if (permit !== null
            && (permit.pngSha256 !== storedReceipt.pngSha256
              || permit.receiptSha256 !== invocationReceiptSha256(storedReceipt))) {
            throw new ImagegenProductionCoordinatorError(
              'IMAGEGEN_RELEASED_PUBLICATION_REHYDRATION_CONFLICT',
              'released publication permit does not match the immutable receipt'
            );
          }
          const expectedQuarantineSha256 = candidate.quarantineAuthoritySha256
            ?? permit?.quarantineAuthoritySha256
            ?? null;
          if (expectedQuarantineSha256 !== null) {
            rehydratedQuarantinedResult = quarantinedResultFromStoredAuthorities({
              claim: storedClaim,
              receipt: storedReceipt,
              identity: candidate.identity
            });
            const diagnosticSha256 = quarantinedResultSha256(rehydratedQuarantinedResult);
            let replayableBlockerUpgrade = false;
            if (diagnosticSha256 !== expectedQuarantineSha256
              && candidate.outcome === 'project_failure'
              && candidate.quarantineAuthoritySha256 === expectedQuarantineSha256
              && permit?.quarantineAuthoritySha256 === expectedQuarantineSha256
              && projectIntegrityGate !== null
              && typeof projectIntegrityGate.inspectProjectGate === 'function') {
              const durable = await projectIntegrityGate.inspectProjectGate({
                projectId: fence.projectId
              });
              const recoveryFence = normalizeRecoveryFenceV1({
                accountIdentityHash: accountContext.accountIdentityHash,
                projectRootIdentity: execution.projectRootIdentity,
                ...fence
              });
              replayableBlockerUpgrade = durable !== null
                && recoveryFenceV1Equals(durable.fullFence, recoveryFence)
                && durable.reasonCode === rehydratedQuarantinedResult.reasonCode
                && durable.quarantinedResultSha256 === diagnosticSha256;
            }
            if (diagnosticSha256 !== expectedQuarantineSha256
              && !replayableBlockerUpgrade) {
              throw new ImagegenProductionCoordinatorError(
                'IMAGEGEN_QUARANTINE_REHYDRATION_CONFLICT',
                'released scheduler quarantine fingerprint differs from the claim diagnostic'
              );
            }
          }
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
        const record = {
          port,
          execution,
          executionKey,
          accountIdentityHash: accountContext.accountIdentityHash,
          claim,
          fence,
          identity,
          schedulerIdentity: candidate.identity,
          reservationToken: candidate.reservationToken,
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
          rehydrated: true,
          quarantinedResult: rehydratedQuarantinedResult,
          releasedPublication: candidate.kind === 'released'
            ? Object.freeze({
                outcome: candidate.outcome,
                publicationAcknowledgedAt: candidate.publicationAcknowledgedAt,
                publicationPermit: candidate.publicationPermit,
                quarantineAuthoritySha256: candidate.quarantineAuthoritySha256
              })
            : null
        };
        if (candidate.kind === 'released') {
          retainedRecoveryClaims.set(claimKey(candidate.identity), record);
        } else {
          claims.set(claimKey(candidate.identity), record);
        }
        if (storedReceipt.state === 'image_recorded') {
          // Restart recovery owns this exact terminal provider result.  Keeping
          // the old project execution lease would make the filesystem handoff
          // report healthy active work and permanently suppress RecoveryPort.
          // Release only the local execution slot; the scheduler reservation,
          // receipt, journal, and claim remain intact for publication replay.
          await finishExecutionSlot({
            port,
            execution,
            executionKey,
            slot: fence.slot,
            result: Object.freeze({
              done: true,
              protectedRecovery: true,
              terminalEvidence: 'image_recorded'
            })
          });
        }
      }
    }
    for (const withdrawal of withdrawals) {
      await retireWithdrawnPendingClaims({
        scheduler,
        result: {
          operationId: withdrawal.operationId,
          removedPendingClaims: withdrawal.identities
        },
        state: withdrawal.nextState,
        supersededWithdrawnClaimKeys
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
      schedulerIdentity: null,
      reservationToken: null,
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
    withProjectIntegrityClear,
    blockProjectIntegrity
  });
  const { routeGrants } = grantController;

  const setProjectClaimingState = ({ projectId, state }) => {
    if (typeof projectId !== 'string' || !projectId
      || !['open', 'pausing', 'paused', 'cancelling', 'cancelled',
        'project_integrity_blocked'].includes(state)) {
      throw new TypeError('project claiming state is invalid');
    }
    if (unpersistedProjectIntegrityBlocks.has(projectId)
      && state !== 'project_integrity_blocked') {
      throw new ImagegenProductionCoordinatorError(
        'PROJECT_INTEGRITY_GATE_PERSISTENCE_FAILED',
        '项目正式冲突的持久 gate 尚未确认；当前进程禁止重新开放该项目'
      );
    }
    if (state === 'open') projectClaimingStates.delete(projectId);
    else projectClaimingStates.set(projectId, state);
    return state;
  };

  const retireWithdrawnPendingClaims = async ({
    scheduler,
    result,
    state,
    supersededWithdrawnClaimKeys = new Set()
  }) => {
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
      if (supersededWithdrawnClaimKeys.has(key)) continue;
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

  const reconcileStartupProjectIntegrityGates = async ({
    scheduler,
    accountContext,
    snapshot
  }) => {
    const projectIds = new Set([
      ...snapshot.projectAdmissions.map(({ projectId }) => projectId),
      ...snapshot.reservations.map(({ identity }) => identity.projectId),
      ...snapshot.queues.flatMap(({ pending }) => pending.map(({ identity }) => identity.projectId)),
      ...(snapshot.releasedReservations ?? []).filter((entry) => (
        entry.quarantineAuthoritySha256 !== null
        || (entry.publicationPermit !== null
          && entry.publicationAcknowledgedAt === null)
      )).map(({ identity }) => identity.projectId)
    ]);
    let current = snapshot;
    for (const projectId of projectIds) {
      const durable = typeof projectIntegrityGate?.inspectProjectGate === 'function'
        ? await projectIntegrityGate.inspectProjectGate({ projectId })
        : await projectIntegrityGate?.readProjectGate?.({ projectId }) === true
          ? Object.freeze({ projectId })
          : null;
      if (durable === null) continue;

      // A durable formal-state blocker is scheduler admission authority, not
      // merely a UI/local flag. Close the local gate before the first awaited
      // scheduler mutation so storage failures remain fail-closed in-process.
      setProjectClaimingState({ projectId, state: 'project_integrity_blocked' });
      const admission = current.projectAdmissions.find(
        (entry) => entry.projectId === projectId
      )?.state ?? 'open';
      if (admission !== 'project_integrity_blocked') {
        const blockerId = createHash('sha256').update(canonicalJson({
          projectId,
          runtimeGeneration: current.runtimeGeneration,
          durable
        })).digest('hex');
        const blocked = await scheduler.setProjectAdmission({
          operationId: `startup-integrity-${blockerId}`,
          projectId,
          runtimeGeneration: current.runtimeGeneration,
          state: 'project_integrity_blocked'
        });
        await retireWithdrawnPendingClaims({
          scheduler,
          result: blocked,
          state: 'project_integrity_blocked'
        });
        routeGrants(blocked.grants, scheduler, accountContext);
        current = await scheduler.inspect();
      }

      // An admission-only reservation has not started a Codex turn and can
      // never contain a generated image. Retire its local claim first, then
      // release scheduler capacity. Turn/image-bound reservations stay exact
      // recovery contexts so RecoveryPort can preserve or quarantine output.
      const unbound = current.reservations.filter((entry) => (
        entry.identity.projectId === projectId
        && entry.identity.threadId === null
      ));
      for (const reservation of unbound) {
        const key = claimKey(reservation.identity);
        const record = claims.get(key);
        if (!record || record.authorities === null || record.claim === null) {
          throw new ImagegenProductionCoordinatorError(
            'IMAGEGEN_PROJECT_GATE_STARTUP_RECONCILIATION_REQUIRED',
            'durable project blocker found an unbound reservation without exact local authority',
            { identity: reservation.identity }
          );
        }
        const reasonCode = 'PROJECT_INTEGRITY_BLOCKED_BEFORE_TURN';
        const message = '项目正式状态已阻断；尚未启动 Codex turn 的 claim 已安全退休。';
        if (record.claim.done !== true && record.startupGateSettled !== true) {
          await record.port.settleIsolated({
            execution: record.execution,
            slot: record.fence.slot,
            claimFence: record.fence,
            errorCode: reasonCode
          });
          record.startupGateSettled = true;
        }
        if (record.startupGateAuthoritiesRetired !== true) {
          const observedAt = typeof durable.blockedAt === 'string'
            ? durable.blockedAt
            : readNow().toISOString();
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
          record.startupGateAuthoritiesRetired = true;
        }
        const aborted = await scheduler.abortUnboundReservation({
          reservationToken: reservation.reservationToken,
          admissionIdentity: reservation.identity,
          reasonCode
        });
        await finishExecutionSlot({
          port: record.port,
          execution: record.execution,
          executionKey: record.executionKey,
          slot: record.fence.slot,
          result: Object.freeze({
            done: true,
            withdrawn: true,
            state: 'project_integrity_blocked'
          })
        });
        claims.delete(key);
        retainedRecoveryClaims.delete(key);
        routeGrants(aborted.grants, scheduler, accountContext);
        current = await scheduler.inspect();
      }
    }
    return current;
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
      schedulerIdentity: record.schedulerIdentity,
      reservationToken: record.reservationToken,
      execution: record.execution,
      claim: record.claim,
      port: record.port,
      generatedImagesRoot: record.generatedImagesRoot,
      sessionRoots: record.sessionRoots,
      preparationState: record.preparationState,
      authorities: record.authorities,
      quarantinedResult: record.quarantinedResult ?? null,
      releasedPublication: record.releasedPublication ?? null,
      retained
    }))
  );

  const withRecoveryPublicationAuthority = async ({
    fullFence: rawFence,
    receipt,
    expectedPngSha256,
    operation,
    completePublication = async () => undefined
  } = {}) => {
    const fullFence = normalizeRecoveryFenceV1(rawFence);
    if (typeof operation !== 'function' || typeof completePublication !== 'function') {
      throw new TypeError('recovery publication authority callbacks are invalid');
    }
    const identityKey = claimKey(fullFence);
    const record = claims.get(identityKey) ?? retainedRecoveryClaims.get(identityKey) ?? null;
    if (record === null || record.accountIdentityHash !== fullFence.accountIdentityHash
      || record.execution.projectRootIdentity !== fullFence.projectRootIdentity
      || typeof record.reservationToken !== 'string'
      || record.schedulerIdentity === null) {
      throw new ImagegenProductionCoordinatorError(
        'IMAGEGEN_RECOVERY_PUBLICATION_AUTHORITY_MISSING',
        '恢复结果没有完整 scheduler reservation authority'
      );
    }
    if (record.quarantinedResult !== null && record.quarantinedResult !== undefined) {
      throw new ImagegenProductionCoordinatorError(
        'IMAGEGEN_QUARANTINE_PUBLICATION_AUTHORITY_REQUIRED',
        '隔离结果只能通过 exact quarantine publication authority 复检落库'
      );
    }
    return manager.withAccountScopedClientAdmission(async (_client, rawAccountContext) => {
      const accountContext = normalizeAccountContext(rawAccountContext);
      const terminalReplay = record.releasedPublication?.outcome === 'provider_success'
        && record.releasedPublication.publicationAcknowledgedAt === null
        && record.releasedPublication.publicationPermit?.quarantineAuthoritySha256 === null;
      if (accountContext.accountIdentityHash !== fullFence.accountIdentityHash
        || (accountContext.runtimeGeneration !== fullFence.runtimeGeneration
          && !terminalReplay)) {
        const error = new ImagegenProductionCoordinatorError(
          'IMAGEGEN_RUNTIME_CHANGED_BEFORE_PUBLICATION',
          'App Server account/runtime 在恢复结果正式落库前发生变化'
        );
        // runtimeGeneration is monotonic.  Once the current managed runtime no
        // longer matches this full fence, retrying the same reservation can
        // never restore authority and would pin a pending runtime switch.
        error.reasonCode = 'RUNTIME_GENERATION_MISMATCH';
        error.protectedRecovery = true;
        throw error;
      }
      const scheduler = await schedulerFor(accountContext);
      let settlement = null;
      let permit = null;
      const result = await withProjectIntegrityClear(record, accountContext, operation, {
        scheduler,
        reservationToken: record.reservationToken,
        boundIdentity: record.schedulerIdentity,
        receipt,
        expectedPngSha256,
        completePublication,
        onSettlement: (value) => { settlement = value; },
        onPermit: (value) => { permit = value; }
      });
      if (settlement === null || permit === null) {
        throw new ImagegenProductionCoordinatorError(
          'IMAGEGEN_SCHEDULER_PUBLICATION_AUTHORITY_REQUIRED',
          '恢复正式落库未完成 durable publication permit 结算'
        );
      }
      routeGrants(settlement.grants, scheduler, accountContext);
      return Object.freeze({
        publicationResult: result,
        capacityReleased: true,
        terminalAuthority: Object.freeze({
          identity: Object.freeze({ ...record.schedulerIdentity }),
          reservationToken: record.reservationToken,
          outcome: 'provider_success',
          permitId: permit.permitId,
          pngSha256: permit.pngSha256,
          receiptSha256: permit.receiptSha256,
          quarantineAuthoritySha256: null
        })
      });
    });
  };

  const withQuarantinedRecoveryPublicationAuthority = async ({
    fullFence: rawFence,
    receipt,
    expectedPngSha256,
    quarantinedResult: rawQuarantinedResult,
    operation,
    completePublication = async () => undefined
  } = {}) => {
    const fullFence = normalizeRecoveryFenceV1(rawFence);
    if (typeof operation !== 'function' || typeof completePublication !== 'function') {
      throw new TypeError('quarantined recovery publication callbacks are invalid');
    }
    const identityKey = claimKey(fullFence);
    const record = claims.get(identityKey) ?? retainedRecoveryClaims.get(identityKey) ?? null;
    if (record === null || record.accountIdentityHash !== fullFence.accountIdentityHash
      || record.execution.projectRootIdentity !== fullFence.projectRootIdentity
      || typeof record.reservationToken !== 'string'
      || record.schedulerIdentity === null) {
      throw new ImagegenProductionCoordinatorError(
        'IMAGEGEN_RECOVERY_PUBLICATION_AUTHORITY_MISSING',
        '隔离复检没有完整 scheduler released-history authority'
      );
    }
    const quarantinedResult = exactQuarantinedResultForRecord(
      record,
      rawQuarantinedResult
    );
    if (quarantinedResult.pngSha256 !== expectedPngSha256
      || receipt?.pngSha256 !== expectedPngSha256) {
      throw new ImagegenProductionCoordinatorError(
        'IMAGEGEN_QUARANTINE_PUBLICATION_HASH_MISMATCH',
        '隔离复检 PNG、不可变 receipt 与正式落库请求不一致'
      );
    }
    await assertVerifiedQuarantineDisposition(record, quarantinedResult);
    const quarantineAuthoritySha256 = quarantinedResultSha256(quarantinedResult);
    return manager.withAccountScopedClientAdmission(async (_client, rawAccountContext) => {
      const accountContext = normalizeAccountContext(rawAccountContext);
      if (accountContext.accountIdentityHash !== fullFence.accountIdentityHash) {
        throw new ImagegenProductionCoordinatorError(
          'IMAGEGEN_RECOVERY_ACCOUNT_MISMATCH',
          '隔离复检不属于当前 Codex 账号'
        );
      }
      const scheduler = await schedulerFor(accountContext);
      if (typeof scheduler.prepareQuarantinedPublicationPermit !== 'function'
        || typeof scheduler.commitQuarantinedPublicationPermit !== 'function') {
        throw new ImagegenProductionCoordinatorError(
          'IMAGEGEN_QUARANTINE_PUBLICATION_AUTHORITY_REQUIRED',
          'scheduler 不支持隔离结果的 released-history publication authority'
        );
      }
      if (projectIntegrityGate === null) {
        throw new ImagegenProductionCoordinatorError(
          'PROJECT_INTEGRITY_GATE_REQUIRED',
          '隔离复检缺少 server-owned project integrity gate'
        );
      }
      const requiresProjectBlock = quarantineReasonRequiresProjectBlock(
        quarantinedResult.reasonCode
      );
      if (!requiresProjectBlock) assertLocalProjectIntegrityClear(fullFence.projectId);
      const gateOperation = (callback) => requiresProjectBlock
        ? projectIntegrityGate.withProjectIntegrityRecheckDecision({
            projectId: fullFence.projectId,
            fullFence,
            quarantinedResult,
            decideBlock: async (error) => {
              const provisional = createProjectIntegrityBlocker({
                record,
                error,
                receipt,
                boundIdentity: record.schedulerIdentity
              });
              if (provisional === null) return null;
              failStopProjectIntegrity(fullFence.projectId);
              if (error && typeof error === 'object') {
                error.projectIntegrityBlocker = provisional;
              }
              return provisional;
            },
            afterBlock: async ({ publicationError, blocker }) => {
              if (permit === null
                || typeof scheduler.replaceQuarantinedPublicationAuthority !== 'function') {
                throw new ImagegenProductionCoordinatorError(
                  'IMAGEGEN_QUARANTINE_PUBLICATION_AUTHORITY_REQUIRED',
                  '新的隔离冲突缺少 exact scheduler special permit replacement authority'
                );
              }
              const replaced = await scheduler.replaceQuarantinedPublicationAuthority({
                reservationToken: record.reservationToken,
                identity: record.schedulerIdentity,
                permitId: permit.permitId,
                pngSha256: permit.pngSha256,
                receiptSha256: permit.receiptSha256,
                previousQuarantineAuthoritySha256: quarantineAuthoritySha256,
                quarantineAuthoritySha256: quarantinedResultSha256(blocker.quarantinedResult)
              });
              routeGrants(replaced.grants, scheduler, accountContext);
              await persistProjectClaimDiagnostic(record, blocker);
              record.quarantinedResult = blocker.quarantinedResult;
              if (publicationError && typeof publicationError === 'object') {
                publicationError.publicationPermitFailed = true;
              }
            }
          }, callback)
        : projectIntegrityGate.withProjectIntegrityClear({
            projectId: fullFence.projectId
          }, callback);
      if ((requiresProjectBlock
          && typeof projectIntegrityGate.withProjectIntegrityRecheckDecision !== 'function')
        || (!requiresProjectBlock
          && typeof projectIntegrityGate.withProjectIntegrityClear !== 'function')) {
        throw new ImagegenProductionCoordinatorError(
          'PROJECT_INTEGRITY_GATE_REQUIRED',
          'project integrity gate 不支持 exact 隔离复检锁域'
        );
      }
      let permit = null;
      let settlement = null;
      const result = await gateOperation(async () => {
        const prepared = await scheduler.prepareQuarantinedPublicationPermit({
          reservationToken: record.reservationToken,
          identity: record.schedulerIdentity,
          pngSha256: expectedPngSha256,
          receiptSha256: invocationReceiptSha256(receipt),
          quarantineAuthoritySha256
        });
        permit = prepared.permit;
        const publicationAuthority = Object.freeze({
          ...accountContext,
          recoveryFence: fullFence,
          publicationPermit: permit,
          quarantineAuthoritySha256
        });
        const publicationResult = await operation(publicationAuthority);
        if (publicationResult?.pngSha256 !== expectedPngSha256) {
          const error = new ImagegenProductionCoordinatorError(
            'FORMAL_OUTPUT_HASH_CONFLICT',
            '隔离复检正式落库未证明 exact PNG SHA-256'
          );
          error.reasonCode = 'FORMAL_OUTPUT_HASH_CONFLICT';
          error.protectedRecovery = true;
          throw error;
        }
        await completePublication(publicationResult);
        settlement = await scheduler.commitQuarantinedPublicationPermit({
          reservationToken: record.reservationToken,
          identity: record.schedulerIdentity,
          permitId: permit.permitId,
          pngSha256: permit.pngSha256,
          receiptSha256: permit.receiptSha256,
          quarantineAuthoritySha256
        });
        return publicationResult;
      });
      if (permit === null || settlement === null) {
        throw new ImagegenProductionCoordinatorError(
          'IMAGEGEN_QUARANTINE_PUBLICATION_AUTHORITY_REQUIRED',
          '隔离复检未完成 durable special publication permit 结算'
        );
      }
      routeGrants(settlement.grants, scheduler, accountContext);
      return Object.freeze({
        publicationResult: result,
        capacityReleased: true,
        terminalAuthority: Object.freeze({
          identity: Object.freeze({ ...record.schedulerIdentity }),
          reservationToken: record.reservationToken,
          outcome: 'provider_success',
          permitId: permit.permitId,
          pngSha256: permit.pngSha256,
          receiptSha256: permit.receiptSha256,
          quarantineAuthoritySha256
        })
      });
    });
  };

  const normalizeTerminalAuthority = (record, value) => {
    const keys = [
      'identity',
      'outcome',
      'permitId',
      'pngSha256',
      'quarantineAuthoritySha256',
      'receiptSha256',
      'reservationToken'
    ];
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).sort().join('\0') !== keys.sort().join('\0')
      || value.outcome !== 'provider_success'
      || typeof value.reservationToken !== 'string'
      || typeof value.permitId !== 'string'
      || !SHA256.test(value.pngSha256)
      || !SHA256.test(value.receiptSha256)
      || !(value.quarantineAuthoritySha256 === null
        || SHA256.test(value.quarantineAuthoritySha256))
      || claimKey(value.identity) !== claimKey(record.schedulerIdentity)
      || value.reservationToken !== record.reservationToken) {
      throw new ImagegenProductionCoordinatorError(
        'IMAGEGEN_TERMINAL_PUBLICATION_AUTHORITY_MISMATCH',
        '业务完成确认未绑定 exact scheduler terminal publication authority'
      );
    }
    return Object.freeze({
      identity: Object.freeze({ ...value.identity }),
      outcome: value.outcome,
      permitId: value.permitId,
      pngSha256: value.pngSha256,
      quarantineAuthoritySha256: value.quarantineAuthoritySha256,
      receiptSha256: value.receiptSha256,
      reservationToken: value.reservationToken
    });
  };

  const acknowledgeRecoveryPublication = async ({
    fullFence: rawFence,
    terminalAuthority: rawTerminalAuthority
  } = {}) => {
    const fullFence = normalizeRecoveryFenceV1(rawFence);
    const identityKey = claimKey(fullFence);
    const record = claims.get(identityKey) ?? retainedRecoveryClaims.get(identityKey) ?? null;
    if (record === null || record.accountIdentityHash !== fullFence.accountIdentityHash
      || record.execution.projectRootIdentity !== fullFence.projectRootIdentity
      || record.schedulerIdentity === null) {
      throw new ImagegenProductionCoordinatorError(
        'IMAGEGEN_RECOVERY_PUBLICATION_AUTHORITY_MISSING',
        '业务完成确认已失去原 scheduler recovery context'
      );
    }
    const terminalAuthority = normalizeTerminalAuthority(record, rawTerminalAuthority);
    await finishExecutionSlot({
      port: record.port,
      execution: record.execution,
      executionKey: record.executionKey,
      slot: record.fence.slot,
      result: Object.freeze({ done: true, recoveryState: 'completed' })
    });
    const acknowledgement = await manager.withAccountScopedClientAdmission(
      async (_client, rawAccountContext) => {
        const accountContext = normalizeAccountContext(rawAccountContext);
        if (accountContext.accountIdentityHash !== fullFence.accountIdentityHash) {
          throw new ImagegenProductionCoordinatorError(
            'IMAGEGEN_RECOVERY_ACCOUNT_MISMATCH',
            '业务完成确认不属于当前 Codex 账号'
          );
        }
        const scheduler = await schedulerFor(accountContext);
        if (typeof scheduler.acknowledgePublicationPermit !== 'function') {
          throw new ImagegenProductionCoordinatorError(
            'IMAGEGEN_SCHEDULER_PUBLICATION_AUTHORITY_REQUIRED',
            'scheduler 不支持 terminal publication acknowledgement'
          );
        }
        return scheduler.acknowledgePublicationPermit(terminalAuthority);
      }
    );
    claims.delete(identityKey);
    retainedRecoveryClaims.delete(identityKey);
    return acknowledgement;
  };

  const acknowledgeQuarantinedRecoveryPublication = createQuarantinedRecoveryAcknowledgement({
    claims,
    retainedRecoveryClaims,
    exactQuarantinedResultForRecord,
    invocationReceiptSha256,
    manager,
    schedulerFor,
    acknowledgeRecoveryPublication
  });

  const retireQuarantinedRecoveryAuthority = async ({
    fullFence: rawFence,
    quarantinedResult: rawQuarantinedResult
  } = {}) => {
    const fullFence = normalizeRecoveryFenceV1(rawFence);
    const identityKey = claimKey(fullFence);
    const record = claims.get(identityKey) ?? retainedRecoveryClaims.get(identityKey) ?? null;
    if (record === null || record.schedulerIdentity === null
      || record.accountIdentityHash !== fullFence.accountIdentityHash
      || record.execution.projectRootIdentity !== fullFence.projectRootIdentity) {
      throw new ImagegenProductionCoordinatorError(
        'IMAGEGEN_RECOVERY_PUBLICATION_AUTHORITY_MISSING',
        '放弃隔离结果时缺少原 scheduler quarantine authority'
      );
    }
    const quarantinedResult = exactQuarantinedResultForRecord(
      record,
      rawQuarantinedResult
    );
    await finishExecutionSlot({
      port: record.port,
      execution: record.execution,
      executionKey: record.executionKey,
      slot: record.fence.slot,
      result: Object.freeze({ done: true, recoveryState: 'retired' })
    });
    const retirement = await manager.withAccountScopedClientAdmission(
      async (_client, rawAccountContext) => {
        const accountContext = normalizeAccountContext(rawAccountContext);
        if (accountContext.accountIdentityHash !== fullFence.accountIdentityHash) {
          throw new ImagegenProductionCoordinatorError(
            'IMAGEGEN_RECOVERY_ACCOUNT_MISMATCH',
            '放弃隔离结果不属于当前 Codex 账号'
          );
        }
        const scheduler = await schedulerFor(accountContext);
        if (typeof scheduler.retireQuarantinedPublicationAuthority !== 'function') {
          throw new ImagegenProductionCoordinatorError(
            'IMAGEGEN_QUARANTINE_PUBLICATION_AUTHORITY_REQUIRED',
            'scheduler 不支持永久退休隔离结果写入资格'
          );
        }
        const snapshot = await scheduler.inspect();
        const released = snapshot.releasedReservations?.find(
          (entry) => entry.reservationToken === record.reservationToken
            && claimKey(entry.identity) === identityKey
        ) ?? null;
        if (released === null) {
          throw new ImagegenProductionCoordinatorError(
            'IMAGEGEN_QUARANTINE_PUBLICATION_AUTHORITY_REQUIRED',
            'scheduler released history 中不存在待放弃的隔离结果'
          );
        }
        const permit = released.publicationPermit;
        return scheduler.retireQuarantinedPublicationAuthority({
          reservationToken: released.reservationToken,
          identity: released.identity,
          permitId: permit?.permitId ?? null,
          pngSha256: permit?.pngSha256 ?? null,
          receiptSha256: permit?.receiptSha256 ?? null,
          quarantineAuthoritySha256: quarantinedResultSha256(quarantinedResult)
        });
      }
    );
    claims.delete(identityKey);
    retainedRecoveryClaims.delete(identityKey);
    return retirement;
  };

  const activateDirectedRetry = createImagegenDirectedRetryController({
    claims,
    retainedRecoveryClaims,
    exactQuarantinedResultForRecord,
    canonicalJson,
    projectIntegrityGate,
    manager,
    schedulerFor,
    executionController,
    readNow,
    stageInputs,
    resolveGeneratedImagesRoot,
    initializeAuthorities
  });

  const reconcileBlockedPublicationPermit = async ({
    fullFence,
    identityKey,
    record,
    scheduler,
    reservation,
    state,
    quarantinedResult: rawQuarantinedResult
  }) => {
    const permit = reservation.publicationPermit;
    const conflict = (message) => {
      const error = new ImagegenProductionCoordinatorError(
        'IMAGEGEN_BLOCKED_PUBLICATION_PERMIT_RECONCILIATION_CONFLICT',
        message
      );
      error.protectedRecovery = true;
      return error;
    };
    if (record === null || permit === null
      || record.reservationToken !== reservation.reservationToken
      || record.accountIdentityHash !== fullFence.accountIdentityHash
      || record.execution.projectRootIdentity !== fullFence.projectRootIdentity
      || record.schedulerIdentity === null
      || claimKey(record.schedulerIdentity) !== identityKey
      || claimKey(reservation.identity) !== identityKey) {
      throw conflict('阻断 claim 缺少与 prepared publication permit 完全一致的恢复权威');
    }
    const [claim, receipt] = await Promise.all([
      record.authorities.journal.inspect(record.fence),
      record.authorities.receipt.readSnapshot()
    ]);
    const quarantinedResult = exactQuarantinedResultForRecord(
      record,
      rawQuarantinedResult
    );
    const reasonCode = claim?.overlayDiagnostic?.reasonCode ?? null;
    if (claim?.state?.overlay !== 'integrity_blocked'
      || typeof reasonCode !== 'string'
      || !QUARANTINE_REASON_CODES.includes(reasonCode)
      || !receipt || receipt.state !== 'image_recorded'
      || receipt.pngSha256 !== permit.pngSha256
      || invocationReceiptSha256(receipt) !== permit.receiptSha256
      || quarantinedResult.pngSha256 !== permit.pngSha256
      || quarantinedResult.reasonCode !== reasonCode
      || claimKey({ ...receipt, projectRootIdentity: receipt.projectRootIdentity }) !== identityKey) {
      throw conflict('阻断 claim、不可变 receipt 与 prepared publication permit 证据不一致');
    }
    const requiresProjectBlock = quarantineReasonRequiresProjectBlock(reasonCode);
    if ((state === 'project_integrity_blocked') !== requiresProjectBlock) {
      throw conflict('claim-local 与 project-level 阻断分类不一致，禁止结算 publication permit');
    }
    if (requiresProjectBlock) {
      if (projectIntegrityGate === null
        || typeof projectIntegrityGate.inspectProjectGate !== 'function') {
        throw conflict('项目级 prepared publication permit 缺少 durable project gate');
      }
      const durable = await projectIntegrityGate.inspectProjectGate({
        projectId: fullFence.projectId
      });
      if (durable === null
        || !recoveryFenceV1Equals(durable.fullFence, fullFence)
        || durable.reasonCode !== reasonCode
        || durable.quarantinedResultSha256
          !== quarantinedResultSha256(quarantinedResult)) {
        throw conflict('durable project gate 与 prepared publication permit 的完整 fence 不一致');
      }
    }
    const quarantineAuthoritySha256 = quarantinedResultSha256(quarantinedResult);
    if (requiresProjectBlock
      && permit.quarantineAuthoritySha256 !== null
      && permit.quarantineAuthoritySha256 !== quarantineAuthoritySha256
      && reservation.outcome === 'project_failure'
      && reservation.quarantineAuthoritySha256 === permit.quarantineAuthoritySha256) {
      if (typeof scheduler.replaceQuarantinedPublicationAuthority !== 'function') {
        throw conflict('scheduler 不支持崩溃后的 exact blocker authority replacement');
      }
      return scheduler.replaceQuarantinedPublicationAuthority({
        reservationToken: reservation.reservationToken,
        identity: reservation.identity,
        permitId: permit.permitId,
        pngSha256: permit.pngSha256,
        receiptSha256: permit.receiptSha256,
        previousQuarantineAuthoritySha256: permit.quarantineAuthoritySha256,
        quarantineAuthoritySha256
      });
    }
    if (typeof scheduler.failQuarantinedPublicationPermit !== 'function') {
      throw conflict('scheduler 不支持 prepared publication permit 的精确失败结算');
    }
    return scheduler.failQuarantinedPublicationPermit({
      reservationToken: reservation.reservationToken,
      identity: reservation.identity,
      permitId: permit.permitId,
      pngSha256: permit.pngSha256,
      receiptSha256: permit.receiptSha256,
      quarantineAuthoritySha256
    });
  };

  const releaseRecoveryClaim = async ({
    fullFence: rawFence,
    state,
    quarantinedResult: rawQuarantinedResult = null
  } = {}) => {
    const fullFence = normalizeRecoveryFenceV1(rawFence);
    const identityKey = claimKey(fullFence);
    const record = claims.get(identityKey) ?? retainedRecoveryClaims.get(identityKey) ?? null;
    const blockedState = ['integrity_blocked', 'project_integrity_blocked'].includes(state);
    if (blockedState && record === null) {
      throw new ImagegenProductionCoordinatorError(
        'IMAGEGEN_RECOVERY_PUBLICATION_AUTHORITY_MISSING',
        '隔离容量释放缺少原 claim 与 scheduler authority'
      );
    }
    let quarantinedResult = null;
    if (blockedState) {
      if (rawQuarantinedResult !== null) {
        quarantinedResult = exactQuarantinedResultForRecord(
          record,
          rawQuarantinedResult
        );
      } else if (record.quarantinedResult !== null
        && record.quarantinedResult !== undefined) {
        quarantinedResult = exactQuarantinedResultForRecord(
          record,
          record.quarantinedResult
        );
      } else {
        const [claim, receipt] = await Promise.all([
          record.authorities.journal.inspect(record.fence),
          record.authorities.receipt.readSnapshot()
        ]);
        quarantinedResult = exactQuarantinedResultForRecord(
          record,
          quarantinedResultFromStoredAuthorities({
            claim,
            receipt,
            identity: record.schedulerIdentity
          })
        );
      }
    }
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
      const releasedReservation = snapshot.releasedReservations?.find(
        (entry) => claimKey(entry.identity) === identityKey
      ) ?? null;
      const publicationReservation = reservation ?? releasedReservation;
      if (publicationReservation?.publicationPermit !== null
        && publicationReservation?.publicationPermit !== undefined) {
        if (!['integrity_blocked', 'project_integrity_blocked'].includes(state)) {
          throw new ImagegenProductionCoordinatorError(
            'IMAGEGEN_RESERVATION_PUBLICATION_IN_PROGRESS',
            'prepared publication permit 只能由成功重放或精确阻断恢复结算'
          );
        }
        const failed = await reconcileBlockedPublicationPermit({
          fullFence,
          identityKey,
          record,
          scheduler,
          reservation: publicationReservation,
          state,
          quarantinedResult
        });
        return Object.freeze({ released: true, grants: failed.grants });
      }
      if (releasedReservation !== null && blockedState) {
        if (typeof scheduler.settleQuarantinedReservation !== 'function') {
          throw new ImagegenProductionCoordinatorError(
            'IMAGEGEN_QUARANTINE_PUBLICATION_AUTHORITY_REQUIRED',
            'scheduler 不支持隔离结果的幂等容量结算'
          );
        }
        const settled = await scheduler.settleQuarantinedReservation({
          reservationToken: releasedReservation.reservationToken,
          identity: releasedReservation.identity,
          quarantineAuthoritySha256: quarantinedResultSha256(quarantinedResult)
        });
        return Object.freeze({ released: true, grants: settled.grants });
      }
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
      const settled = blockedState
        ? await scheduler.settleQuarantinedReservation({
            reservationToken: reservation.reservationToken,
            identity: reservation.identity,
            quarantineAuthoritySha256: quarantinedResultSha256(quarantinedResult)
          })
        : await scheduler.settleReservation({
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
      record.quarantinedResult = quarantinedResult;
      record.releasedPublication = Object.freeze({
        outcome: 'project_failure',
        publicationAcknowledgedAt: null,
        publicationPermit: record.releasedPublication?.publicationPermit ?? null,
        quarantineAuthoritySha256: quarantinedResultSha256(quarantinedResult)
      });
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

  const pollOnceInternal = async () => {
    // Desktop entry prewarming is deliberately best-effort so the window can
    // open even while Codex is still coming up. Request host startup on every
    // poll, but never await a background start/revalidation here: this
    // coordinator has one poll flight, so a hung startup promise would
    // otherwise make every later timer tick reuse that same flight and strand
    // a durable queue in "queue-ready" forever. Admission below remains the
    // authoritative readiness gate and will fail fast until the session is
    // actually ready; the next interval then retries safely.
    if (typeof manager.start === 'function') {
      try {
        void Promise.resolve(manager.start()).catch((error) => {
          lastWarning = safeError(error);
        });
      } catch (error) {
        lastWarning = safeError(error);
      }
    }
    return manager.withAccountScopedClientAdmission(
    async (client, rawAccountContext) => {
      if (closed) return Object.freeze({ status: 'closed' });
      const accountContext = normalizeAccountContext(rawAccountContext);
      const pinAdapter = requirePinAdapter(createPinAdapter(client, accountContext));
      await workspace.prepare();
      const scheduler = await schedulerFor(accountContext);
      let snapshot = await scheduler.inspect();
      await rehydrateSchedulerClaims({ client, accountContext, scheduler, snapshot });
      snapshot = await scheduler.inspect();
      snapshot = await reconcileStartupProjectIntegrityGates({
        scheduler,
        accountContext,
        snapshot
      });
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
        lastError = protectedRecoveryError();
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
      // A grant flight settles outside this poll flight.  Do not erase its
      // protected-recovery diagnostic while the exact claim is still retained;
      // doing so made a terminal publication failure look like healthy active
      // generation forever.
      lastError = protectedRecoveryError();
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
  };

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
    withRecoveryPublicationAuthority,
    withQuarantinedRecoveryPublicationAuthority,
    acknowledgeRecoveryPublication,
    acknowledgeQuarantinedRecoveryPublication,
    activateDirectedRetry,
    retireQuarantinedRecoveryAuthority,
    releaseRecoveryClaim,
    setProjectAdmission,
    setProjectClaimingState,
    lanes: LANES
  });
};
