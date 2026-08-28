import {
  ImagegenAppServerAttemptError,
  annotateError,
  freezeDeep,
  frozenClone,
  isRecord,
  officialTerminalFailureError,
  requiredId
} from './imagegen-app-server-attempt-contract.mjs';
import {
  VERIFIED_CODEX_APP_SERVER_V0150_IMAGE_GENERATION_PROTOCOL,
  createCodexAppServerV0150ImageGenerationEvidenceAccumulator,
  crossCheckCodexAppServerV0150ImageGenerationSnapshots,
  parseCodexAppServerV0150ImageGenerationItemNotification,
  parseCodexAppServerV0150RawImageGenerationCompletedNotification
} from './codex-app-server/image-generation-evidence.mjs';
import { performance } from 'node:perf_hooks';

const TRANSIENT_THREAD_READ_CODES = new Set([
  'CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_NOT_TERMINAL',
  'CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_INCOMPLETE'
]);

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

export const createImagegenNotificationObserver = ({
  client,
  receiptStore,
  claimIdentity,
  attemptLedger,
  onImageStarted,
  maxBufferedNotifications,
  fallbackReadIntervalMs,
  fallbackReadMaxAttempts,
  fallbackReadDeadlineMs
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
  let fallbackDeadlineAt = null;
  let fallbackReadInFlight = false;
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

  const fallbackDeadlineError = (cause = undefined) => new ImagegenAppServerAttemptError(
    'CODEX_IMAGEGEN_EVIDENCE_TERMINAL_SNAPSHOT_MISSING',
    'bounded thread/read fallback did not prove one terminal exact ImageGen turn',
    { cause, details: { fallbackAttempts, fallbackReadDeadlineMs } }
  );

  const readThreadBeforeDeadline = async () => {
    const remainingMs = fallbackDeadlineAt - performance.now();
    if (remainingMs <= 0) throw fallbackDeadlineError();
    let deadlineTimer;
    try {
      return await Promise.race([
        Promise.resolve().then(() => client.readThread(
          expectedThreadId,
          { includeTurns: true }
        )),
        new Promise((_, reject) => {
          deadlineTimer = setTimeout(
            () => reject(fallbackDeadlineError()),
            remainingMs
          );
          deadlineTimer.unref?.();
        })
      ]);
    } finally {
      clearTimeout(deadlineTimer);
    }
  };

  const scheduleFallbackRead = () => {
    if (terminal || completedEvidence === null || fallbackTimer !== null
      || fallbackReadInFlight) return;
    if (fallbackDeadlineAt === null) {
      fallbackDeadlineAt = performance.now() + fallbackReadDeadlineMs;
    }
    const remainingMs = Math.max(0, fallbackDeadlineAt - performance.now());
    fallbackTimer = setTimeout(() => {
      fallbackTimer = null;
      if (terminal) return;
      fallbackAttempts += 1;
      fallbackReadInFlight = true;
      void readThreadBeforeDeadline().then((response) => {
        eventTail = eventTail.then(async () => {
          fallbackReadInFlight = false;
          if (terminal) return;
          try {
            crossCheckCodexAppServerV0150ImageGenerationSnapshots({
              completedEvidence,
              threadReadResponse: response,
              protocolToken
            });
          } catch (error) {
            if (fallbackAttempts < fallbackReadMaxAttempts
              && performance.now() < fallbackDeadlineAt
              && (transientThreadRead(error) || error?.method === 'thread/read')) {
              scheduleFallbackRead();
              return;
            }
            if (transientThreadRead(error) || error?.method === 'thread/read') {
              throw fallbackDeadlineError(error);
            }
            throw error;
          }
          accumulator.addThreadReadResponse(response);
          await finishEvidence();
        }).catch(poison);
      }, (error) => {
        eventTail = eventTail.then(() => {
          fallbackReadInFlight = false;
          if (terminal) return;
          if (error?.code === 'CODEX_IMAGEGEN_EVIDENCE_TERMINAL_SNAPSHOT_MISSING') {
            throw error;
          }
          if (fallbackAttempts < fallbackReadMaxAttempts
            && performance.now() < fallbackDeadlineAt
            && (transientThreadRead(error) || error?.method === 'thread/read')) {
            scheduleFallbackRead();
            return;
          }
          if (transientThreadRead(error) || error?.method === 'thread/read') {
            throw fallbackDeadlineError(error);
          }
          throw error;
        }).catch(poison);
      });
    }, Math.min(fallbackReadIntervalMs, remainingMs));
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
      try {
        crossCheckCodexAppServerV0150ImageGenerationSnapshots({
          completedEvidence,
          turnCompletedNotification: notification,
          protocolToken
        });
      } catch (error) {
        // Live 0.150 may emit a terminal summary view before thread/read can
        // return the full turn. The summary is never accepted as evidence;
        // retain the exact formal item lifecycle and require the bounded full
        // thread/read fallback instead.
        if (error?.code === 'CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_INCOMPLETE') {
          scheduleFallbackRead();
          return;
        }
        throw error;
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
