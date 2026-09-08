import { isAbsolute } from 'node:path';

import {
  createManagedCodexThreadLifecycle
} from './managed-codex-thread-lifecycle.mjs';
import {
  ImagegenAppServerAttemptError,
  annotateError,
  assertAttemptIdentity,
  dispatchIdFor,
  freezeDeep,
  frozenClone,
  isRecord,
  normalizeClaimIdentity,
  readTrustedImagegenTerminalOutcome,
  requireClient,
  requireManagedTextInput,
  requireNonNegativeInteger,
  requirePositiveInteger,
  requireReceiptStore,
  requireThreadPinAdapter,
  requiredId
} from './imagegen-app-server-attempt-contract.mjs';
import { createImagegenNotificationObserver } from './imagegen-app-server-notification-observer.mjs';
import {
  CodexImageGenerationEvidenceError
} from './codex-app-server/image-generation-evidence.mjs';

export const MAX_IMAGEGEN_APP_SERVER_NOTIFICATION_BUFFER = 256;

const DETERMINISTIC_PRE_DISPATCH_CODES = new Set([
  'CODEX_MANAGED_THREAD_PROTECTION_FAILED',
  'CODEX_MANAGED_THREAD_NAME_FAILED',
  'CODEX_INVOCATION_REGISTRATION_FAILED',
  'CODEX_BEFORE_TURN_START_FAILED',
  'CODEX_THREAD_LIST_FAILED',
  'CODEX_MANAGED_THREAD_LIFECYCLE_POISONED'
]);

export {
  ImagegenAppServerAttemptError,
  readTrustedImagegenTerminalOutcome
};

const createReceiptAttemptLedger = ({
  receiptStore,
  claimIdentity,
  dispatchId,
  onTurnBound
}) => {
  const assertRecordIdentity = (record) => {
    if (!isRecord(record)) throw new TypeError('attempt ledger record must be an object');
    return assertAttemptIdentity(claimIdentity, record.attemptIdentity);
  };

  const registerThread = async (threadId) => {
    const fixedThreadId = requiredId(threadId, 'threadId');
    const snapshot = await receiptStore.readSnapshot();
    if (snapshot?.threadId !== null && snapshot?.threadId !== fixedThreadId) return false;
    await receiptStore.registerInvocation({ identity: claimIdentity, threadId: fixedThreadId });
    return true;
  };

  const protectTurnStart = async ({
    threadId,
    turnId = null,
    lifecycleState,
    failureCode = null,
    requestId = null,
    runtimeGeneration = null,
    connectionEpoch = null
  }) => {
    const fixedThreadId = requiredId(threadId, 'threadId');
    const snapshot = await receiptStore.readSnapshot();
    if (snapshot?.stableState === 'turn_started'
      && snapshot.threadId === fixedThreadId
      && (turnId === null || snapshot.turnId === turnId)) {
      return snapshot;
    }
    return receiptStore.protectUncertainTurnStart({
      identity: claimIdentity,
      threadId: fixedThreadId,
      dispatchId,
      lifecycleState,
      failureCode,
      requestId,
      runtimeGeneration,
      connectionEpoch
    });
  };

  return Object.freeze({
    async recordThreadId(record) {
      assertRecordIdentity(record);
      return registerThread(record.threadId);
    },
    async recordInvocationRegistered(record) {
      assertRecordIdentity(record);
      return registerThread(record.threadId);
    },
    async recordThreadReconciliation(record) {
      assertRecordIdentity(record);
      return true;
    },
    async isThreadBound(threadId) {
      const snapshot = await receiptStore.readSnapshot();
      return snapshot?.threadId === requiredId(threadId, 'threadId');
    },
    async authorizeBeforeTurnStart({ threadId }) {
      return receiptStore.authorizeTurnStart({
        identity: claimIdentity,
        threadId: requiredId(threadId, 'threadId'),
        dispatchId
      });
    },
    async recordTurnStarted(record) {
      assertRecordIdentity(record);
      const threadId = requiredId(record.threadId, 'threadId');
      const turnId = requiredId(record.turnId, 'turnId');
      await receiptStore.bindTurn({
        identity: claimIdentity,
        threadId,
        turnId,
        dispatchId
      });
      await onTurnBound(freezeDeep({
        claimIdentity: frozenClone(claimIdentity, 'claimIdentity'),
        threadId,
        turnId
      }));
    },
    async recordTurnStartFailure(record) {
      assertRecordIdentity(record);
      return protectTurnStart({
        threadId: record.threadId,
        lifecycleState: 'turn_start_rejected',
        failureCode: record.failureCode ?? null,
        requestId: record.requestId ?? null
      });
    },
    async recordTurnStartUncertain(record) {
      assertRecordIdentity(record);
      return protectTurnStart({
        threadId: record.threadId,
        turnId: record.turnId ?? null,
        lifecycleState: requiredId(record.lifecycleState, 'lifecycleState'),
        failureCode: record.failureCode ?? null,
        requestId: record.requestId ?? null,
        runtimeGeneration: record.runtimeGeneration ?? null,
        connectionEpoch: record.connectionEpoch ?? null
      });
    }
  });
};

const createFinalize = ({ lifecycle, threadId }) => {
  let flight = null;
  let result = null;
  return async ({ businessCommitted, capacityReleased, terminalName } = {}) => {
    if (result !== null) return result;
    if (flight !== null) return flight;
    flight = lifecycle.finalizeInvocation({
      threadId,
      terminalName,
      businessCommitted,
      capacityReleased
    });
    try {
      result = await flight;
      return result;
    } finally {
      if (result === null) flight = null;
    }
  };
};

/**
 * Executes one already-claimed ImageGen invocation through the audited Codex
 * App Server 0.150 item lifecycle. The caller owns business settlement and
 * account-capacity release; this runner consequently returns, but never calls,
 * the gated managed-thread finalizer.
 */
export const runImagegenAppServerAttempt = async (options = {}) => {
  const claimIdentity = normalizeClaimIdentity(
    options.claimIdentity ?? options.attemptIdentity
  );
  const pinAdapter = requireThreadPinAdapter(options.pinAdapter);
  const client = requireClient(options.client);
  const receiptStore = requireReceiptStore(options.receiptStore);
  const managedCwd = options.managedCwd;
  if (typeof managedCwd !== 'string' || !isAbsolute(managedCwd)
    || managedCwd.includes('\0')) {
    throw new TypeError('managedCwd must be an absolute path');
  }
  const activeName = requiredId(options.activeName, 'activeName');
  const input = requireManagedTextInput(options.input);
  const threadStartCoordinator = options.managedCodexThreadStartCoordinator
    ?? options.threadStartCoordinator;
  const onTurnBound = options.onTurnBound ?? (async () => {});
  const onImageStarted = options.onImageStarted ?? options.onImageBound ?? (async () => {});
  if (typeof onTurnBound !== 'function' || typeof onImageStarted !== 'function') {
    throw new TypeError('onTurnBound and onImageStarted must be functions');
  }
  const maxBufferedNotifications = requirePositiveInteger(
    options.maxBufferedNotifications ?? MAX_IMAGEGEN_APP_SERVER_NOTIFICATION_BUFFER,
    'maxBufferedNotifications',
    4096
  );
  const fallbackReadIntervalMs = requireNonNegativeInteger(
    options.fallbackReadIntervalMs ?? 1_000,
    'fallbackReadIntervalMs',
    60_000
  );
  const fallbackReadMaxAttempts = requirePositiveInteger(
    options.fallbackReadMaxAttempts ?? 60,
    'fallbackReadMaxAttempts',
    100
  );
  const fallbackReadDeadlineMs = requirePositiveInteger(
    options.fallbackReadDeadlineMs ?? 60_000,
    'fallbackReadDeadlineMs',
    10 * 60_000
  );
  const dispatchId = requiredId(
    options.dispatchId ?? dispatchIdFor(claimIdentity),
    'dispatchId'
  );

  const attemptLedger = createReceiptAttemptLedger({
    receiptStore,
    claimIdentity,
    dispatchId,
    onTurnBound
  });
  const observer = createImagegenNotificationObserver({
    client,
    receiptStore,
    claimIdentity,
    attemptLedger,
    onImageStarted,
    maxBufferedNotifications,
    fallbackReadIntervalMs,
    fallbackReadMaxAttempts,
    fallbackReadDeadlineMs
  });
  const lifecycle = createManagedCodexThreadLifecycle({
    client,
    managedCwd,
    attemptLedger,
    threadStartCoordinator,
    pinAdapter,
    beforeTurnStart: observer.beforeTurnStart
  });

  let invocation = null;
  let finalize = null;
  try {
    invocation = await lifecycle.startInvocation({
      attemptIdentity: claimIdentity,
      activeName,
      input: [],
      developerInstructions: input[0].text,
      turnOptions: options.turnOptions ?? {}
    });
    finalize = createFinalize({ lifecycle, threadId: invocation.threadId });
    await observer.bindTurn(invocation.turnId);
    const outcome = await observer.waitForOutcome({ signal: options.signal ?? null });
    if (!outcome.ok) throw outcome.error;
    await invocation.disposeTurnObservers();
    return Object.freeze({
      threadId: invocation.threadId,
      turnId: invocation.turnId,
      itemId: outcome.evidence.itemId,
      evidence: outcome.evidence,
      receipt: outcome.receipt,
      pinWarning: invocation.pinWarning,
      finalize
    });
  } catch (rawError) {
    const threadId = invocation?.threadId ?? rawError?.threadId ?? null;
    const turnId = invocation?.turnId ?? rawError?.turnId ?? null;
    if (finalize === null && threadId !== null) {
      finalize = createFinalize({ lifecycle, threadId });
    }
    const deterministicPreDispatch = rawError?.protectedRecovery !== true
      && (rawError?.deterministicPreDispatch === true
        || DETERMINISTIC_PRE_DISPATCH_CODES.has(rawError?.code)
        || (rawError?.method === 'turn/start' && rawError?.outcomeUnknown === false));
    const error = annotateError(rawError, {
      deterministicPreDispatch,
      protectedRecovery: deterministicPreDispatch
        ? rawError?.protectedRecovery === true
        : true,
      claimIdentity: frozenClone(claimIdentity, 'claimIdentity'),
      threadId,
      turnId,
      itemId: rawError?.itemId ?? null,
      pinWarning: invocation?.pinWarning ?? null,
      ...((invocation?.disposeManagedThreadProtection
        ?? rawError?.disposeManagedThreadProtection)
        ? {
            disposeManagedThreadProtection: invocation?.disposeManagedThreadProtection
              ?? rawError.disposeManagedThreadProtection
          }
        : {}),
      ...(invocation?.disposeTurnObservers
        ? { disposeTurnObservers: invocation.disposeTurnObservers }
        : {}),
      ...(finalize ? { finalize } : {})
    });
    throw error;
  }
};

export const isImagegenEvidenceError = (error) => (
  error instanceof CodexImageGenerationEvidenceError
  || error instanceof ImagegenAppServerAttemptError
);
