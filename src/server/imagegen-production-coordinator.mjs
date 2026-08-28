import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { normalizeClaimFenceV1 } from '../../engine/scripts/lib/imagegen-claim-contract.mjs';
import { makeImagegenExecScript } from '../../engine/scripts/lib/imagegen-exec-script.mjs';
import { readTrustedImagegenTerminalOutcome } from './imagegen-app-server-attempt.mjs';
import { openImagegenGlobalScheduler } from './imagegen-global-scheduler.mjs';
import { createImagegenInvocationReceiptStore } from './imagegen-invocation-receipt-store.mjs';
import {
  createImagegenProductionExecutionController
} from './imagegen-production-execution-controller.mjs';
import {
  createImagegenProductionGrantController
} from './imagegen-production-grant-controller.mjs';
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
  extensionFor,
  hashText,
  managedTurnInput,
  normalizeAccountContext,
  normalizeClaimResult,
  normalizeExecution,
  referenceInputsFor,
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
  const actionFlights = new Map();
  let timer = null;
  let closed = false;
  let pollFlight = null;
  let lastError = null;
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

  const schedulerFor = async (accountContext) => {
    const account = normalizeAccountContext(accountContext);
    let scheduler = schedulers.get(account.accountIdentityHash);
    if (scheduler) {
      const snapshot = await scheduler.inspect();
      if (snapshot.runtimeGeneration !== account.runtimeGeneration) {
        if (snapshot.reservations.length > 0
          || snapshot.queues.some((entry) => entry.pending.length > 0)) {
          throw new ImagegenProductionCoordinatorError(
            'RUNTIME_GENERATION_RECOVERY_REQUIRED',
            '旧 App Server runtime 仍有 ImageGen claim，已阻止新 runtime 静默接管',
            {
              accountIdentityHash: account.accountIdentityHash,
              expected: snapshot.runtimeGeneration,
              observed: account.runtimeGeneration
            }
          );
        }
        await scheduler.switchRuntimeGeneration({
          operationId: `runtime-switch:${snapshot.runtimeGeneration}:${account.runtimeGeneration}`,
          expectedRuntimeGeneration: snapshot.runtimeGeneration,
          nextRuntimeGeneration: account.runtimeGeneration
        });
      }
      return scheduler;
    }
    scheduler = requireScheduler(await openScheduler({
      applicationStateRoot: stateRoot,
      accountIdentityHash: account.accountIdentityHash,
      initialRuntimeGeneration: account.runtimeGeneration
    }));
    schedulers.set(account.accountIdentityHash, scheduler);
    return scheduler;
  };

  const stageInputs = async ({ execution, claim, fence }) => {
    const staging = await workspace.prepareClaimStaging({
      projectId: fence.projectId,
      lane: fence.lane,
      executionId: fence.executionId,
      claimId: fence.claimId
    });
    const copied = [];
    for (const input of referenceInputsFor(claim)) {
      copied.push(await workspace.copyInput({
        projectId: fence.projectId,
        lane: fence.lane,
        executionId: fence.executionId,
        claimId: fence.claimId,
        inputId: input.inputId,
        inputRole: input.role,
        fileExtension: extensionFor(input.path),
        sourcePath: input.path,
        expectedSourceFingerprint: input.expectedSourceFingerprint
      }));
    }
    const source = copied.find((entry, index) => referenceInputsFor(claim)[index].role === 'source');
    const referenceFingerprints = copied
      .filter((entry, index) => referenceInputsFor(claim)[index].role === 'reference')
      .map((entry) => entry.receipt.sourceFingerprint);
    const stagedReferencePaths = copied.map((entry) => entry.inputPath);
    const execScript = makeImagegenExecScript({
      prompt: claim.imagegenRequest.prompt,
      referencedImagePaths: stagedReferencePaths
    });
    return Object.freeze({
      staging,
      execScript,
      input: managedTurnInput({ execScript, fence, queueItemKey: claim.queueItemKey }),
      promptSha256: hashText(claim.imagegenRequest.prompt),
      sourceImageFingerprint: source?.receipt.sourceFingerprint ?? null,
      referenceFingerprints: Object.freeze(referenceFingerprints),
      stagedReferencePaths: Object.freeze(stagedReferencePaths),
      execution
    });
  };

  const initializeAuthorities = async ({ execution, claim, fence, staged, generatedImagesRoot }) => {
    await mkdir(execution.projectStateRoot, { recursive: true });
    const journal = createJournal({
      journalFile: join(execution.projectStateRoot, JOURNAL_FILENAME[fence.lane]),
      projectId: fence.projectId,
      projectRootIdentity: execution.projectRootIdentity,
      lane: fence.lane
    });
    const identity = Object.freeze({
      ...fence,
      projectRootIdentity: execution.projectRootIdentity
    });
    const receipt = createReceipt({
      receiptFile: join(staged.staging.stagingPath, 'invocation-receipt.v1.json'),
      generatedImagesRoot
    });
    const initialization = Object.freeze({
      queueItemKey: claim.queueItemKey,
      fence,
      promptSha256: staged.promptSha256,
      sourceImageFingerprint: staged.sourceImageFingerprint,
      referenceFingerprints: staged.referenceFingerprints
    });
    await journal.initializeClaim(initialization);
    await receipt.initializeClaim({
      identity,
      promptSha256: staged.promptSha256,
      sourceImageFingerprint: staged.sourceImageFingerprint,
      referenceFingerprints: staged.referenceFingerprints
    });
    return Object.freeze({ journal, receipt, identity });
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
    // Capability proof is deliberately repeated immediately before every
    // local claim. No project state may be mutated when the real runtime lacks
    // mandatory pin support.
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
    findClaim: (key) => claims.get(key),
    removeClaim: (key) => claims.delete(key),
    finishExecutionSlot,
    claimNext: (options) => claimSlot(options)
  });
  const { routeGrants } = grantController;

  const pollOnceInternal = async () => manager.withAccountScopedClientAdmission(
    async (client, rawAccountContext) => {
      if (closed) return Object.freeze({ status: 'closed' });
      const accountContext = normalizeAccountContext(rawAccountContext);
      const pinAdapter = requirePinAdapter(createPinAdapter(client, accountContext));
      await workspace.prepare();
      const scheduler = await schedulerFor(accountContext);
      const snapshot = await scheduler.inspect();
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
    orphanedGrant: grantController.snapshot().orphanedGrant,
    claims: claims.size,
    ...executionController.snapshot(),
    activeGrants: grantController.snapshot().activeGrants,
    accounts: Object.freeze([...schedulers.keys()].sort()),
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
    lanes: LANES
  });
};
