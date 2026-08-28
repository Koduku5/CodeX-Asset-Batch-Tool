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
  hasExactKeys,
  isRecord,
  normalizeClaimIdentity,
  officialTerminalFailureError,
  readTrustedImagegenTerminalOutcome,
  requireClient,
  requireManagedTextInput,
  requireNonNegativeInteger,
  requirePositiveInteger,
  requireReceiptStore,
  requireSupportedPinAdapter,
  requiredId
} from './imagegen-app-server-attempt-contract.mjs';
import {
  CodexImageGenerationEvidenceError,
  VERIFIED_CODEX_APP_SERVER_V0150_IMAGE_GENERATION_PROTOCOL,
  createCodexAppServerV0150ImageGenerationEvidenceAccumulator,
  crossCheckCodexAppServerV0150ImageGenerationSnapshots,
  parseCodexAppServerV0150ImageGenerationItemNotification,
  parseCodexAppServerV0150RawImageGenerationCompletedNotification
} from './codex-app-server/image-generation-evidence.mjs';

export const MAX_IMAGEGEN_APP_SERVER_NOTIFICATION_BUFFER = 256;

const TRANSIENT_THREAD_READ_CODES = new Set([
  'CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_NOT_TERMINAL'
]);
const DETERMINISTIC_PRE_DISPATCH_CODES = new Set([
  'CODEX_MANAGED_THREAD_NAME_FAILED',
  'CODEX_MANAGED_THREAD_PIN_FAILED',
  'CODEX_INVOCATION_REGISTRATION_FAILED',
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

const notificationTurnIdentity = (notification) => {
  const params = notification.params;
  const topLevel = typeof params.turnId === 'string' ? params.turnId : null;
  const embedded = isRecord(params.turn) && typeof params.turn.id === 'string'
    ? params.turn.id
    : null;
  if (topLevel !== null && embedded !== null && topLevel !== embedded) {
    throw new ImagegenAppServerAttemptError(
      'CODEX_IMAGEGEN_EVIDENCE_IDENTITY_CONFLICT',
      'notification top-level turnId conflicts with embedded turn.id'
    );
  }
  return topLevel ?? embedded;
};

const isImageRelatedNotification = (notification, itemId) => {
  if (!isRecord(notification) || !isRecord(notification.params)) return true;
  const method = typeof notification.method === 'string' ? notification.method : '';
  const item = isRecord(notification.params.item) ? notification.params.item : null;
  const type = typeof item?.type === 'string' ? item.type : '';
  const candidateItemId = typeof item?.id === 'string' ? item.id : null;
  const routedItemId = typeof notification.params.itemId === 'string'
    ? notification.params.itemId
    : candidateItemId;
  return /image[_-]?generation/iu.test(method)
    || type === 'imageGeneration'
    || type === 'image_generation_call'
    || (itemId !== null && routedItemId === itemId);
};

const createImagegenNotificationObserver = ({
  client,
  receiptStore,
  claimIdentity,
  attemptLedger,
  onImageStarted,
  maxBufferedNotifications,
  fallbackReadIntervalMs,
  fallbackReadMaxAttempts
}) => {
  const protocolToken = VERIFIED_CODEX_APP_SERVER_V0150_IMAGE_GENERATION_PROTOCOL;
  let expectedThreadId = null;
  let expectedTurnId = null;
  let expectedItemId = null;
  let accumulator = null;
  let completedEvidence = null;
  let bufferedRawNotification = null;
  let unsubscribe = null;
  let disposed = false;
  let bound = false;
  let terminal = false;
  let failure = null;
  let eventTail = Promise.resolve();
  let fallbackTimer = null;
  let fallbackAttempts = 0;
  const buffered = [];
  let resolveOutcome;
  const outcomePromise = new Promise((resolve) => { resolveOutcome = resolve; });

  const clearFallbackTimer = () => {
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
  };

  const exactContext = () => ({
    protectedRecovery: true,
    claimIdentity: frozenClone(claimIdentity, 'claimIdentity'),
    threadId: expectedThreadId,
    turnId: expectedTurnId,
    itemId: expectedItemId
  });

  const poison = (cause) => {
    if (failure !== null) return failure;
    if (terminal) return cause;
    failure = annotateError(cause, exactContext());
    terminal = true;
    clearFallbackTimer();
    resolveOutcome(Object.freeze({ ok: false, error: failure }));
    return failure;
  };

  const assertNotificationEnvelope = (notification) => {
    if (!isRecord(notification) || typeof notification.method !== 'string'
      || notification.method.length === 0 || !isRecord(notification.params)) {
      throw new ImagegenAppServerAttemptError(
        'CODEX_IMAGEGEN_EVIDENCE_NOTIFICATION_INVALID',
        'Codex App Server notification envelope is invalid'
      );
    }
    const { params } = notification;
    if (typeof params.threadId === 'string'
      && requiredId(params.threadId, 'notification.threadId') !== expectedThreadId) {
      throw new ImagegenAppServerAttemptError(
        'CODEX_IMAGEGEN_EVIDENCE_IDENTITY_CONFLICT',
        'notification belongs to another managed thread',
        { details: { expectedThreadId, observedThreadId: params.threadId } }
      );
    }
    const observedTurnId = notificationTurnIdentity(notification);
    if (observedTurnId !== null && expectedTurnId !== null
      && requiredId(observedTurnId, 'notification.turnId') !== expectedTurnId) {
      throw new ImagegenAppServerAttemptError(
        'CODEX_IMAGEGEN_EVIDENCE_IDENTITY_CONFLICT',
        'notification belongs to another managed turn',
        { details: { expectedTurnId, observedTurnId } }
      );
    }
  };

  const finishEvidence = async () => {
    if (terminal) return;
    const evidence = accumulator.build();
    if (evidence.snapshots === null) {
      throw new ImagegenAppServerAttemptError(
        'CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_MISSING',
        'ImageGen item lifecycle lacks turn/completed or terminal thread/read proof'
      );
    }
    if (evidence.status !== 'completed' || evidence.failure !== null) {
      throw officialTerminalFailureError({
        evidence,
        claimIdentity,
        expectedIdentity: {
          threadId: expectedThreadId,
          turnId: expectedTurnId,
          itemId: expectedItemId
        }
      });
    }
    const receipt = await receiptStore.recordImageCompleted({
      identity: claimIdentity,
      evidence
    });
    terminal = true;
    clearFallbackTimer();
    resolveOutcome(Object.freeze({ ok: true, evidence, receipt }));
  };

  const transientThreadRead = (error) => TRANSIENT_THREAD_READ_CODES.has(error?.code)
    || (error?.code === 'CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_AMBIGUOUS'
      && error?.details?.candidateCount === 0);

  const scheduleFallbackRead = () => {
    if (terminal || completedEvidence === null || fallbackTimer !== null) return;
    fallbackTimer = setTimeout(() => {
      fallbackTimer = null;
      eventTail = eventTail.then(async () => {
        if (terminal) return;
        fallbackAttempts += 1;
        let response;
        try {
          response = await client.readThread(expectedThreadId, { includeTurns: true });
          crossCheckCodexAppServerV0150ImageGenerationSnapshots({
            completedEvidence,
            threadReadResponse: response,
            protocolToken
          });
        } catch (error) {
          if (fallbackAttempts < fallbackReadMaxAttempts
            && (transientThreadRead(error) || error?.method === 'thread/read')) {
            scheduleFallbackRead();
            return;
          }
          if (transientThreadRead(error) || error?.method === 'thread/read') {
            throw new ImagegenAppServerAttemptError(
              'CODEX_IMAGEGEN_EVIDENCE_TERMINAL_SNAPSHOT_MISSING',
              'bounded thread/read fallback did not prove one terminal exact ImageGen turn',
              { cause: error, details: { fallbackAttempts } }
            );
          }
          throw error;
        }
        accumulator.addThreadReadResponse(response);
        await finishEvidence();
      }).catch(poison);
    }, fallbackReadIntervalMs);
  };

  const bindFirstImageItem = async (parsed, notification) => {
    expectedItemId = parsed.itemId;
    accumulator = createCodexAppServerV0150ImageGenerationEvidenceAccumulator({
      expectedIdentity: {
        threadId: expectedThreadId,
        turnId: expectedTurnId,
        itemId: expectedItemId
      },
      protocolToken
    });
    await receiptStore.bindImageStarted({
      identity: claimIdentity,
      threadId: expectedThreadId,
      turnId: expectedTurnId,
      itemId: expectedItemId
    });
    await onImageStarted(freezeDeep({
      claimIdentity: frozenClone(claimIdentity, 'claimIdentity'),
      threadId: expectedThreadId,
      turnId: expectedTurnId,
      itemId: expectedItemId
    }));
    accumulator.addItemNotification(notification);
    if (bufferedRawNotification !== null) {
      accumulator.addRawCompletedNotification(bufferedRawNotification);
      bufferedRawNotification = null;
    }
  };

  const handleNotification = async (notification) => {
    if (terminal) return;
    assertNotificationEnvelope(notification);
    const { method, params } = notification;
    const item = isRecord(params.item) ? params.item : null;

    if (method === 'item/started' || method === 'item/completed') {
      if (!item || typeof item.type !== 'string') {
        throw new ImagegenAppServerAttemptError(
          'CODEX_IMAGEGEN_EVIDENCE_SCHEMA_DRIFT',
          `${method} lacks an audited item type`
        );
      }
      if (item.type !== 'imageGeneration') return;
      if (expectedItemId !== null && typeof item.id === 'string'
        && item.id !== expectedItemId) {
        throw new ImagegenAppServerAttemptError(
          'CODEX_IMAGEGEN_EVIDENCE_MULTIPLE_IMAGE_CANDIDATES',
          `${method} introduced a second ImageGen item candidate`,
          { details: { expectedItemId, candidateItemId: item.id } }
        );
      }
      const parsed = parseCodexAppServerV0150ImageGenerationItemNotification(
        notification,
        expectedItemId === null ? null : {
          threadId: expectedThreadId,
          turnId: expectedTurnId,
          itemId: expectedItemId
        },
        protocolToken
      );
      if (parsed.threadId !== expectedThreadId || parsed.turnId !== expectedTurnId) {
        throw new ImagegenAppServerAttemptError(
          'CODEX_IMAGEGEN_EVIDENCE_IDENTITY_CONFLICT',
          `${method} belongs to another exact thread/turn`
        );
      }
      if (method === 'item/started') {
        if (expectedItemId === null) {
          await bindFirstImageItem(parsed, notification);
          return;
        }
        accumulator.addItemNotification(notification);
        return;
      }
      if (accumulator === null) {
        throw new ImagegenAppServerAttemptError(
          'CODEX_IMAGEGEN_EVIDENCE_LIFECYCLE_INCOMPLETE',
          'item/completed arrived without the unique preceding ImageGen item/started'
        );
      }
      accumulator.addItemNotification(notification);
      completedEvidence = parsed;
      scheduleFallbackRead();
      return;
    }

    if (method === 'rawResponseItem/completed') {
      if (!item || item.type !== 'image_generation_call') return;
      const parsed = parseCodexAppServerV0150RawImageGenerationCompletedNotification(
        notification,
        expectedItemId === null ? null : {
          threadId: expectedThreadId,
          turnId: expectedTurnId,
          itemId: expectedItemId
        },
        protocolToken
      );
      if (parsed.threadId !== expectedThreadId || parsed.turnId !== expectedTurnId) {
        throw new ImagegenAppServerAttemptError(
          'CODEX_IMAGEGEN_EVIDENCE_IDENTITY_CONFLICT',
          'raw image generation supplement belongs to another exact thread/turn'
        );
      }
      if (accumulator !== null) {
        accumulator.addRawCompletedNotification(notification);
        return;
      }
      if (bufferedRawNotification !== null) {
        const previous = JSON.stringify(bufferedRawNotification);
        const current = JSON.stringify(notification);
        if (previous !== current) {
          throw new ImagegenAppServerAttemptError(
            'CODEX_IMAGEGEN_EVIDENCE_MULTIPLE_RAW_CANDIDATES',
            'multiple conflicting raw image candidates arrived before formal item binding'
          );
        }
        return;
      }
      bufferedRawNotification = notification;
      return;
    }

    if (method === 'turn/completed') {
      if (accumulator === null || completedEvidence === null) {
        throw new ImagegenAppServerAttemptError(
          'CODEX_IMAGEGEN_EVIDENCE_LIFECYCLE_INCOMPLETE',
          'turn/completed cannot replace formal item/started plus item/completed evidence'
        );
      }
      accumulator.addTurnCompletedNotification(notification);
      await finishEvidence();
      return;
    }

    if (isImageRelatedNotification(notification, expectedItemId)) {
      throw new ImagegenAppServerAttemptError(
        'CODEX_IMAGEGEN_EVIDENCE_SCHEMA_DRIFT',
        'managed ImageGen turn received an unaudited image-related notification',
        { details: { method } }
      );
    }
  };

  const enqueueNotification = (notification) => {
    eventTail = eventTail.then(() => handleNotification(notification)).catch(poison);
    return eventTail;
  };

  const dispose = async () => {
    if (disposed) return false;
    disposed = true;
    clearFallbackTimer();
    if (typeof unsubscribe === 'function') return unsubscribe();
    return false;
  };

  const beforeTurnStart = async ({ threadId }) => {
    if (expectedThreadId !== null || disposed) {
      throw new ImagegenAppServerAttemptError(
        'CODEX_IMAGEGEN_OBSERVER_REUSED',
        'one ImageGen evidence observer may bind only one managed thread'
      );
    }
    expectedThreadId = requiredId(threadId, 'threadId');
    unsubscribe = client.subscribeNotifications(
      { threadId: expectedThreadId },
      async (rawNotification) => {
        let notification;
        try {
          notification = frozenClone(rawNotification, 'App Server notification');
        } catch (error) {
          poison(new ImagegenAppServerAttemptError(
            'CODEX_IMAGEGEN_EVIDENCE_NOTIFICATION_INVALID',
            'App Server notification could not be snapshotted before processing',
            { cause: error }
          ));
          return;
        }
        if (!bound) {
          if (buffered.length >= maxBufferedNotifications) {
            poison(new ImagegenAppServerAttemptError(
              'CODEX_IMAGEGEN_EVIDENCE_BUFFER_OVERFLOW',
              'pre-turn ImageGen notification buffer exceeded its fixed bound',
              { details: { maxBufferedNotifications } }
            ));
            return;
          }
          buffered.push(notification);
          return;
        }
        await enqueueNotification(notification);
      }
    );
    if (typeof unsubscribe !== 'function') {
      throw new ImagegenAppServerAttemptError(
        'CODEX_IMAGEGEN_EVIDENCE_SUBSCRIPTION_INVALID',
        'App Server notification subscription did not return a disposer'
      );
    }
    try {
      await attemptLedger.authorizeBeforeTurnStart({ threadId: expectedThreadId });
      if (failure !== null) throw failure;
    } catch (error) {
      await dispose().catch(() => {});
      throw error;
    }
    return dispose;
  };

  const bindTurn = async (turnId) => {
    if (bound || expectedThreadId === null) {
      throw new ImagegenAppServerAttemptError(
        'CODEX_IMAGEGEN_TURN_BIND_INVALID',
        'ImageGen observer cannot bind a turn more than once'
      );
    }
    expectedTurnId = requiredId(turnId, 'turnId');
    bound = true;
    for (const notification of buffered.splice(0)) {
      if (terminal) break;
      await enqueueNotification(notification);
    }
    await eventTail;
    if (failure !== null) throw failure;
  };

  const waitForOutcome = async ({ signal = null } = {}) => {
    if (!bound) throw new TypeError('ImageGen observer turn is not bound');
    if (signal === null || signal === undefined) return outcomePromise;
    if (!isRecord(signal) || typeof signal.aborted !== 'boolean'
      || typeof signal.addEventListener !== 'function'
      || typeof signal.removeEventListener !== 'function') {
      throw new TypeError('signal must be an AbortSignal');
    }
    if (signal.aborted) {
      poison(new ImagegenAppServerAttemptError(
        'CODEX_IMAGEGEN_ATTEMPT_ABORTED',
        'managed ImageGen evidence wait was aborted',
        { cause: signal.reason ?? null }
      ));
      return outcomePromise;
    }
    const onAbort = () => poison(new ImagegenAppServerAttemptError(
      'CODEX_IMAGEGEN_ATTEMPT_ABORTED',
      'managed ImageGen evidence wait was aborted',
      { cause: signal.reason ?? null }
    ));
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      return await outcomePromise;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  };

  return Object.freeze({ beforeTurnStart, bindTurn, waitForOutcome });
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
  // Capability proof is deliberately first. Unsupported production runtimes
  // must fail before receipt, thread, scheduler callback, or observer effects.
  const pinAdapter = requireSupportedPinAdapter(options.pinAdapter);
  const client = requireClient(options.client);
  const receiptStore = requireReceiptStore(options.receiptStore);
  const claimIdentity = normalizeClaimIdentity(
    options.claimIdentity ?? options.attemptIdentity
  );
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
    options.fallbackReadIntervalMs ?? 250,
    'fallbackReadIntervalMs',
    60_000
  );
  const fallbackReadMaxAttempts = requirePositiveInteger(
    options.fallbackReadMaxAttempts ?? 20,
    'fallbackReadMaxAttempts',
    100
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
    fallbackReadMaxAttempts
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
      input,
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
      finalize
    });
  } catch (rawError) {
    const threadId = invocation?.threadId ?? rawError?.threadId ?? null;
    const turnId = invocation?.turnId ?? rawError?.turnId ?? null;
    if (finalize === null && threadId !== null) {
      finalize = createFinalize({ lifecycle, threadId });
    }
    const deterministicPreDispatch = rawError?.deterministicPreDispatch === true
      || DETERMINISTIC_PRE_DISPATCH_CODES.has(rawError?.code)
      || (rawError?.method === 'turn/start' && rawError?.outcomeUnknown === false);
    const error = annotateError(rawError, {
      deterministicPreDispatch,
      protectedRecovery: deterministicPreDispatch
        ? rawError?.protectedRecovery === true
        : true,
      claimIdentity: frozenClone(claimIdentity, 'claimIdentity'),
      threadId,
      turnId,
      itemId: rawError?.itemId ?? null,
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
