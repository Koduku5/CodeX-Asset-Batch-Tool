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
import {
  imagegenFallbackReadDelay,
  isTransientImagegenThreadReadError,
  readImagegenThreadBeforeDeadline,
  recoverImagegenEvidenceFromThreadRead
} from './imagegen-app-server-thread-read-recovery.mjs';
import {
  imagegenNotificationTurnIdentity,
  isImagegenRelatedNotification
} from './imagegen-app-server-notification-routing.mjs';
import { performance } from 'node:perf_hooks';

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
  let turnBoundAtMs = null;
  let accumulator = null;
  let startedEvidence = null;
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
  let terminalHintObserved = false;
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
    const observedTurnId = imagegenNotificationTurnIdentity(notification);
    if (observedTurnId !== null && expectedTurnId !== null
      && requiredId(observedTurnId, 'notification.turnId') !== expectedTurnId) {
      throw new ImagegenAppServerAttemptError(
        'CODEX_IMAGEGEN_EVIDENCE_IDENTITY_CONFLICT',
        'notification belongs to another managed turn',
        { details: { expectedTurnId, observedTurnId } }
      );
    }
  };

  const finishCollectedEvidence = async (evidence) => {
    if (terminal) return;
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

  const finishEvidence = async () => finishCollectedEvidence(accumulator.build());

  const fallbackDeadlineError = (cause = undefined) => new ImagegenAppServerAttemptError(
    'CODEX_IMAGEGEN_EVIDENCE_TERMINAL_SNAPSHOT_MISSING',
    'bounded thread/read fallback did not prove one terminal exact ImageGen turn',
    { cause, details: { fallbackAttempts, fallbackReadDeadlineMs } }
  );

  const beginTerminalRecovery = () => {
    if (terminalHintObserved) return;
    terminalHintObserved = true;
    fallbackAttempts = 0;
    fallbackDeadlineAt = performance.now() + fallbackReadDeadlineMs;
    clearFallbackTimer();
  };

  const scheduleFallbackRead = () => {
    if (terminal || !bound || fallbackTimer !== null
      || fallbackReadInFlight) return;
    const remainingMs = fallbackDeadlineAt === null ? Infinity
      : Math.max(0, fallbackDeadlineAt - performance.now());
    fallbackTimer = setTimeout(() => {
      fallbackTimer = null;
      if (terminal) return;
      fallbackDeadlineAt ??= performance.now() + fallbackReadDeadlineMs;
      fallbackAttempts += 1;
      fallbackReadInFlight = true;
      void readImagegenThreadBeforeDeadline({
        client,
        threadId: expectedThreadId,
        remainingMs: fallbackDeadlineAt - performance.now(),
        createDeadlineError: fallbackDeadlineError
      }).then((response) => {
        eventTail = eventTail.then(async () => {
          fallbackReadInFlight = false;
          if (terminal) return;
          try {
            if (completedEvidence === null) {
              // A dropped item/completed notification must not strand a
              // successfully completed managed turn. Rebuild the same formal
              // lifecycle from the exact terminal thread/read snapshot, using
              // the observed item/started identity and chronology anchor.
              const recoveryStartedAtMs = startedEvidence?.startedAtMs ?? turnBoundAtMs;
              const recoveredEvidence = recoverImagegenEvidenceFromThreadRead({
                threadId: expectedThreadId,
                turnId: expectedTurnId,
                itemId: expectedItemId,
                threadReadResponse: response,
                startedAtMs: recoveryStartedAtMs,
                rawCompletedNotification: bufferedRawNotification,
                protocolToken
              });
              if (expectedItemId === null) {
                expectedItemId = recoveredEvidence.itemId;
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
              }
              await finishCollectedEvidence(recoveredEvidence);
              return;
            }
            crossCheckCodexAppServerV0150ImageGenerationSnapshots({
              completedEvidence,
              threadReadResponse: response,
              protocolToken
            });
          } catch (error) {
            if (!terminalHintObserved
              && error?.code === 'CODEX_IMAGEGEN_EVIDENCE_SNAPSHOT_NOT_TERMINAL') {
              // An exact, validated running turn is healthy. Only lost reads
              // or terminal evidence recovery consume the bounded budget.
              fallbackAttempts = 0;
              fallbackDeadlineAt = null;
              scheduleFallbackRead();
              return;
            }
            if (fallbackAttempts < fallbackReadMaxAttempts
              && performance.now() < fallbackDeadlineAt
              && (isTransientImagegenThreadReadError(error) || error?.method === 'thread/read')) {
              scheduleFallbackRead();
              return;
            }
            if (isTransientImagegenThreadReadError(error) || error?.method === 'thread/read') {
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
            && (isTransientImagegenThreadReadError(error) || error?.method === 'thread/read')) {
            scheduleFallbackRead();
            return;
          }
          if (isTransientImagegenThreadReadError(error) || error?.method === 'thread/read') {
            throw fallbackDeadlineError(error);
          }
          throw error;
        }).catch(poison);
      });
    }, imagegenFallbackReadDelay({
      hasCompletionNotification: completedEvidence !== null,
      intervalMs: fallbackReadIntervalMs,
      remainingMs
    }));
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
    startedEvidence = parsed;
    if (bufferedRawNotification !== null) {
      accumulator.addRawCompletedNotification(bufferedRawNotification);
      // Retain the supplement for terminal snapshot recovery if completion is lost.
    }
    scheduleFallbackRead();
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
      beginTerminalRecovery();
      if (accumulator === null) {
        // Completion notifications are an optional fast path. Without the
        // matching start notification, accept nothing from this payload and
        // require the exact terminal thread/read authority instead.
        scheduleFallbackRead();
        return;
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
        bufferedRawNotification = notification;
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
      beginTerminalRecovery();
      if (accumulator === null) {
        // A turn notification without the item lifecycle is only a wake-up
        // hint. The durable thread/read snapshot must prove the exact image.
        scheduleFallbackRead();
        return;
      }
      if (completedEvidence === null) {
        // The exact item/started identity is already persisted. A full
        // thread/read snapshot is the recovery authority when the formal
        // completion notification was lost.
        scheduleFallbackRead();
        return;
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

    if (isImagegenRelatedNotification(notification, expectedItemId)) {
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
    turnBoundAtMs = Date.now();
    bound = true;
    for (const notification of buffered.splice(0)) {
      if (terminal) break;
      await enqueueNotification(notification);
    }
    await eventTail;
    if (failure !== null) throw failure;
    scheduleFallbackRead();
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
