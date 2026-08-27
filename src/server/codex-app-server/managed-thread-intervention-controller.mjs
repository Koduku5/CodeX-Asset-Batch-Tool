import { listManagedCodexThreadsExhaustively } from '../managed-codex-thread-lifecycle.mjs';

export const MANAGED_THREAD_RECONCILE_INTERVAL_MS = 5_000;
export const MANAGED_THREAD_DELETE_CONFIRM_DELAY_MS = 2_000;
export const MANAGED_THREAD_ARCHIVE_WINDOW_MS = 60_000;
export const MANAGED_THREAD_ARCHIVE_DRAIN_THRESHOLD = 3;
export const MANAGED_THREAD_TERMINAL_COMMIT_COORDINATION =
  'production_must_stop_and_await_idle_before_terminal_commit';

const MONITORED_STATES = new Set([
  'active',
  'externally_archived',
  'restoring',
  'draining'
]);
const NOTIFICATION_METHODS = Object.freeze([
  'thread/archived',
  'thread/unarchived',
  'thread/deleted'
]);
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;
const MAX_IDENTIFIER_LENGTH = 512;
const MAX_THREAD_NAME_LENGTH = 120;

const isRecord = (value) => value !== null && typeof value === 'object'
  && !Array.isArray(value);

const requireInterface = (value, methods, label) => {
  if (!isRecord(value) || methods.some((method) => typeof value[method] !== 'function')) {
    throw new TypeError(`${label} must implement ${methods.join(', ')}`);
  }
  return value;
};

const safeString = (value, label, maximum = MAX_IDENTIFIER_LENGTH) => {
  if (typeof value !== 'string' || value.length < 1 || value.length > maximum
    || CONTROL_CHARACTERS.test(value)) {
    throw new TypeError(`${label} must be a non-empty control-safe string`);
  }
  return value;
};

const safeErrorSummary = (stage, error) => Object.freeze({
  stage,
  code: typeof error?.code === 'string' ? error.code : null,
  message: typeof error?.message === 'string' ? error.message : String(error),
  outcomeUnknown: error?.outcomeUnknown === true
});

const notificationThreadId = (notification, route) => {
  if (!isRecord(notification?.params)) return null;
  const params = notification.params;
  const supplied = [];
  let payloadCandidates = 0;
  const addCandidate = (owner, key, { payload = false } = {}) => {
    if (!isRecord(owner) || !Object.hasOwn(owner, key)) return true;
    const value = owner[key];
    if (typeof value !== 'string' || value.length < 1
      || value.length > MAX_IDENTIFIER_LENGTH || CONTROL_CHARACTERS.test(value)) {
      return false;
    }
    supplied.push(value);
    if (payload) payloadCandidates += 1;
    return true;
  };
  if (route !== undefined && (!isRecord(route) || !addCandidate(route, 'threadId'))) return null;
  if (!addCandidate(params, 'threadId', { payload: true })) return null;
  for (const [field, idField] of [
    ['thread', 'id'],
    ['turn', 'threadId'],
    ['item', 'threadId']
  ]) {
    if (!Object.hasOwn(params, field)) continue;
    if (!isRecord(params[field])
      || !addCandidate(params[field], idField, { payload: true })) {
      return null;
    }
  }
  if (payloadCandidates === 0 || supplied.length === 0) return null;
  return supplied.every((value) => value === supplied[0]) ? supplied[0] : null;
};

const defaultDelay = (milliseconds) => new Promise((resolve) => {
  setTimeout(resolve, milliseconds);
});

export class ManagedThreadInterventionControllerError extends Error {
  constructor(code, message, { cause = undefined, details = undefined } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'ManagedThreadInterventionControllerError';
    this.code = code;
    this.details = Object.freeze(isRecord(details) ? { ...details } : {});
  }
}

/**
 * Detects and repairs human intervention in managed Codex threads.
 *
 * This controller deliberately has no claim, scheduler, ImageGen, receipt, or
 * business-commit dependency. Its locator is non-authoritative and may only be
 * used to locate a thread and publish intervention state. Production
 * composition must stop this controller and await whenIdle() before serially
 * committing a terminal locator state; the locator is not an RPC lease.
 */
export const createManagedThreadInterventionController = ({
  client,
  locatorIndex,
  managedCwd,
  pinAdapter,
  resolveActiveName,
  classifyThreadReadFailure = () => 'uncertain',
  onIntervention = async () => {},
  now = () => new Date(),
  delay = defaultDelay,
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval
} = {}) => {
  const fixedClient = requireInterface(client, [
    'listThreads',
    'readThread',
    'unarchiveThread',
    'setThreadName',
    'subscribeNotifications'
  ], 'Codex App Server client');
  const fixedLocatorIndex = requireInterface(locatorIndex, [
    'readLocator',
    'listLocators',
    'updateLocatorLifecycle'
  ], 'managed thread locator index');
  const fixedCwd = safeString(managedCwd, 'managedCwd', 32_767);
  if (!isRecord(pinAdapter) || typeof pinAdapter.supported !== 'boolean'
    || (pinAdapter.supported === true && typeof pinAdapter.setPinned !== 'function')) {
    throw new TypeError('pinAdapter must declare supported and implement setPinned when supported');
  }
  if (typeof resolveActiveName !== 'function'
    || typeof classifyThreadReadFailure !== 'function'
    || typeof onIntervention !== 'function'
    || typeof now !== 'function'
    || typeof delay !== 'function'
    || typeof setIntervalImpl !== 'function'
    || typeof clearIntervalImpl !== 'function') {
    throw new TypeError('managed thread intervention controller dependencies are invalid');
  }

  let running = false;
  let timer = null;
  let subscriptions = [];
  let reconcileFlight = null;
  let forceSerial = Promise.resolve();
  let locatorSerial = Promise.resolve();
  let lastClockMs = null;
  let lastReconciledAt = null;
  let lastError = null;
  let lastEvent = null;
  const restorationFlights = new Map();
  const background = new Set();
  const archiveHistory = new Map();

  const timestamp = () => {
    const value = now();
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
      throw new TypeError('now must return a valid Date');
    }
    const milliseconds = value.getTime();
    if (lastClockMs !== null && milliseconds < lastClockMs) {
      throw new ManagedThreadInterventionControllerError(
        'MANAGED_THREAD_INTERVENTION_CLOCK_ROLLBACK',
        '系统时钟早于上一次托管线程干预检测时间'
      );
    }
    lastClockMs = milliseconds;
    return Object.freeze({ milliseconds, iso: value.toISOString() });
  };

  const recordError = (stage, error) => {
    lastError = safeErrorSummary(stage, error);
    return lastError;
  };

  const withLocatorSerial = (operation) => {
    const result = locatorSerial.then(operation, operation);
    locatorSerial = result.then(() => undefined, () => undefined);
    return result;
  };

  const interventionEvent = (kind, locator, {
    source,
    drainWorker = false,
    reasonCode = null,
    stage = null,
    detectedAt = undefined
  }) => Object.freeze({
    version: 1,
    kind,
    source,
    threadId: locator.threadId,
    projectId: locator.projectId,
    projectRootIdentity: locator.projectRootIdentity,
    lane: locator.lane,
    executionId: locator.executionId,
    claimId: locator.claimId,
    turnId: locator.turnId,
    itemId: locator.itemId,
    lifecycleState: locator.lifecycleState,
    drainWorker,
    reasonCode,
    stage,
    detectedAt: detectedAt ?? timestamp().iso
  });

  const publish = async (event) => {
    lastEvent = event;
    try {
      await onIntervention(event);
    } catch (error) {
      recordError('publish_intervention', error);
    }
    return event;
  };

  const trackBackground = (promise, stage) => {
    const tracked = Promise.resolve(promise)
      .catch((error) => {
        recordError(stage, error);
        return Object.freeze({ ok: false, error: safeErrorSummary(stage, error) });
      })
      .finally(() => background.delete(tracked));
    background.add(tracked);
    return tracked;
  };

  const archiveIncident = (threadId, milliseconds) => {
    const floor = milliseconds - MANAGED_THREAD_ARCHIVE_WINDOW_MS;
    const retained = (archiveHistory.get(threadId) ?? []).filter((entry) => entry >= floor);
    retained.push(milliseconds);
    archiveHistory.set(threadId, retained);
    return retained.length >= MANAGED_THREAD_ARCHIVE_DRAIN_THRESHOLD;
  };

  const markExternallyArchived = (threadId, source) => withLocatorSerial(async () => {
    const previous = await fixedLocatorIndex.readLocator(threadId);
    if (!previous || !MONITORED_STATES.has(previous.lifecycleState)) return null;
    let locator = previous;
    let newIncident = false;
    if (previous.lifecycleState === 'active') {
      locator = await fixedLocatorIndex.updateLocatorLifecycle(threadId, 'externally_archived');
      newIncident = true;
    } else if (previous.lifecycleState === 'restoring' && source === 'notification') {
      locator = await fixedLocatorIndex.updateLocatorLifecycle(threadId, 'externally_archived');
      newIncident = true;
    }
    const detected = timestamp();
    const drainWorker = newIncident
      ? archiveIncident(threadId, detected.milliseconds)
      : previous.lifecycleState === 'draining';
    if (drainWorker && locator.lifecycleState === 'externally_archived') {
      locator = await fixedLocatorIndex.updateLocatorLifecycle(threadId, 'draining');
    }
    if (!newIncident && locator.lifecycleState !== 'draining') {
      return Object.freeze({ locator, event: null, restore: true });
    }
    const event = interventionEvent('external_archive_detected', locator, {
      source,
      drainWorker,
      detectedAt: detected.iso
    });
    return Object.freeze({ locator, event, restore: true });
  });

  const markExternallyUnarchived = (threadId, source) => withLocatorSerial(async () => {
    const previous = await fixedLocatorIndex.readLocator(threadId);
    if (!previous || !MONITORED_STATES.has(previous.lifecycleState)) return null;
    let locator = previous;
    let drainWorker = previous.lifecycleState === 'draining';
    if (previous.lifecycleState === 'active') {
      const detected = timestamp();
      locator = await fixedLocatorIndex.updateLocatorLifecycle(threadId, 'externally_archived');
      drainWorker = archiveIncident(threadId, detected.milliseconds);
      locator = await fixedLocatorIndex.updateLocatorLifecycle(
        threadId,
        drainWorker ? 'draining' : 'restoring'
      );
    } else if (previous.lifecycleState === 'externally_archived') {
      locator = await fixedLocatorIndex.updateLocatorLifecycle(threadId, 'restoring');
    } else if (!['restoring', 'draining'].includes(previous.lifecycleState)) {
      return null;
    }
    return Object.freeze({
      locator,
      event: interventionEvent('external_unarchive_detected', locator, {
        source,
        drainWorker
      }),
      restore: true
    });
  });

  const markExternallyDeleted = (threadId, source) => withLocatorSerial(async () => {
    const previous = await fixedLocatorIndex.readLocator(threadId);
    if (!previous || !MONITORED_STATES.has(previous.lifecycleState)) return null;
    const locator = await fixedLocatorIndex.updateLocatorLifecycle(threadId, 'externally_deleted');
    return interventionEvent('external_delete_detected', locator, { source });
  });

  const restorationFailure = async (locator, source, stage, error) => {
    const summary = safeErrorSummary(stage, error);
    recordError(stage, error);
    const event = interventionEvent('restoration_failed', locator, {
      source,
      drainWorker: locator.lifecycleState === 'draining',
      reasonCode: summary.code,
      stage
    });
    await publish(event);
    return Object.freeze({
      ok: false,
      threadId: locator.threadId,
      lifecycleState: locator.lifecycleState,
      error: summary,
      event
    });
  };

  const restoreManagedThread = async (threadId, { source, alreadyUnarchived }) => {
    let locator = await withLocatorSerial(async () => fixedLocatorIndex.readLocator(threadId));
    if (!locator || !MONITORED_STATES.has(locator.lifecycleState)) {
      return Object.freeze({ ok: false, threadId, skipped: true, lifecycleState: null });
    }
    if (pinAdapter.supported !== true) {
      const error = new ManagedThreadInterventionControllerError(
        typeof pinAdapter.code === 'string'
          ? pinAdapter.code
          : 'CODEX_THREAD_PINNING_UNSUPPORTED',
        '当前 Codex App Server 运行时不能证明线程已恢复置顶'
      );
      return restorationFailure(locator, source, 'pin_unsupported', error);
    }

    locator = await withLocatorSerial(async () => {
      const current = await fixedLocatorIndex.readLocator(threadId);
      if (!current || !MONITORED_STATES.has(current.lifecycleState)) return current;
      if (current.lifecycleState === 'externally_archived') {
        return fixedLocatorIndex.updateLocatorLifecycle(threadId, 'restoring');
      }
      return current;
    });
    if (!locator || !MONITORED_STATES.has(locator.lifecycleState)) {
      return Object.freeze({ ok: false, threadId, skipped: true, lifecycleState: null });
    }

    if (alreadyUnarchived !== true) {
      try {
        await fixedClient.unarchiveThread(threadId);
      } catch (error) {
        return restorationFailure(locator, source, 'unarchive_thread', error);
      }
    }

    let activeName;
    try {
      activeName = safeString(
        await resolveActiveName(Object.freeze({ ...locator })),
        'resolved active thread name',
        MAX_THREAD_NAME_LENGTH
      );
    } catch (error) {
      return restorationFailure(locator, source, 'resolve_active_name', error);
    }
    try {
      await fixedClient.setThreadName(threadId, activeName);
    } catch (error) {
      return restorationFailure(locator, source, 'restore_thread_name', error);
    }
    try {
      await pinAdapter.setPinned(threadId, true);
    } catch (error) {
      return restorationFailure(locator, source, 'restore_thread_pin', error);
    }

    const settled = await withLocatorSerial(async () => {
      const current = await fixedLocatorIndex.readLocator(threadId);
      if (!current || !MONITORED_STATES.has(current.lifecycleState)) return current;
      if (current.lifecycleState === 'restoring') {
        return fixedLocatorIndex.updateLocatorLifecycle(threadId, 'active');
      }
      return current;
    });
    if (!settled || !['active', 'draining'].includes(settled.lifecycleState)) {
      return Object.freeze({
        ok: false,
        threadId,
        skipped: true,
        lifecycleState: settled?.lifecycleState ?? null
      });
    }
    const event = interventionEvent('thread_restored', settled, {
      source,
      drainWorker: settled.lifecycleState === 'draining'
    });
    await publish(event);
    return Object.freeze({
      ok: true,
      threadId,
      lifecycleState: settled.lifecycleState,
      drainWorker: settled.lifecycleState === 'draining',
      event
    });
  };

  const scheduleRestoration = (threadId, options) => {
    const existing = restorationFlights.get(threadId);
    if (existing) return existing;
    const flight = restoreManagedThread(threadId, options)
      .catch(async (error) => {
        const locator = await withLocatorSerial(async () => fixedLocatorIndex.readLocator(threadId));
        if (!locator) throw error;
        return restorationFailure(locator, options.source, 'restore_thread_unexpected', error);
      })
      .finally(() => restorationFlights.delete(threadId));
    restorationFlights.set(threadId, flight);
    return flight;
  };

  const handleNotification = async (notification, route = undefined) => {
    if (!isRecord(notification) || !NOTIFICATION_METHODS.includes(notification.method)) {
      return Object.freeze({ handled: false, reason: 'unsupported_notification' });
    }
    const threadId = notificationThreadId(notification, route);
    if (threadId === null) {
      return Object.freeze({ handled: false, reason: 'thread_id_missing' });
    }
    if (notification.method === 'thread/deleted') {
      const event = await markExternallyDeleted(threadId, 'notification');
      if (!event) return Object.freeze({ handled: false, reason: 'locator_not_monitored' });
      await publish(event);
      return Object.freeze({ handled: true, event, restorationScheduled: false });
    }
    const marked = notification.method === 'thread/archived'
      ? await markExternallyArchived(threadId, 'notification')
      : await markExternallyUnarchived(threadId, 'notification');
    if (!marked) return Object.freeze({ handled: false, reason: 'locator_not_monitored' });
    if (marked.event) await publish(marked.event);
    trackBackground(scheduleRestoration(threadId, {
      source: 'notification',
      alreadyUnarchived: notification.method === 'thread/unarchived'
    }), 'notification_restoration');
    return Object.freeze({
      handled: true,
      event: marked.event,
      restorationScheduled: true
    });
  };

  const readMissingProof = async (threadId) => {
    try {
      await fixedClient.readThread(threadId, { includeTurns: false });
      return Object.freeze({ missing: false, uncertain: false });
    } catch (error) {
      if (error?.outcomeUnknown === true) {
        return Object.freeze({ missing: false, uncertain: true });
      }
      let classification;
      try {
        classification = await classifyThreadReadFailure(error);
      } catch (classificationError) {
        recordError('classify_thread_read_failure', classificationError);
        return Object.freeze({ missing: false, uncertain: true });
      }
      return classification === 'missing'
        ? Object.freeze({ missing: true, uncertain: false })
        : Object.freeze({ missing: false, uncertain: true });
    }
  };

  const performReconcile = async (source) => {
    // A successful pass clears prior diagnostics, while any failure recorded
    // during this pass remains visible through getStatus().
    lastError = null;
    const startedAt = timestamp().iso;
    const firstSnapshot = await listManagedCodexThreadsExhaustively({
      client: fixedClient,
      managedCwd: fixedCwd,
      useStateDbOnly: false
    });
    const activeIds = new Set(firstSnapshot.active.map(({ id }) => id));
    const archivedIds = new Set(firstSnapshot.archived.map(({ id }) => id));
    const locators = (await fixedLocatorIndex.listLocators()).filter(
      (locator) => MONITORED_STATES.has(locator.lifecycleState)
    );
    const archivedDetected = [];
    const restored = [];
    const restorationFailed = [];
    const unresolved = [];
    const deleted = [];
    const restorationRequests = new Map();
    const missingLocators = [];

    for (const locator of locators) {
      if (archivedIds.has(locator.threadId)) {
        const marked = await markExternallyArchived(locator.threadId, source);
        if (marked?.event) {
          archivedDetected.push(locator.threadId);
          await publish(marked.event);
        }
        if (marked?.restore) restorationRequests.set(locator.threadId, false);
      } else if (activeIds.has(locator.threadId)) {
        if (['externally_archived', 'restoring'].includes(locator.lifecycleState)) {
          restorationRequests.set(locator.threadId, true);
        }
      } else {
        missingLocators.push(locator);
      }
    }

    const firstMissingProofs = await Promise.all(missingLocators.map(async (locator) => ({
      locator,
      proof: await readMissingProof(locator.threadId)
    })));
    const deletionCandidates = firstMissingProofs.filter(({ proof }) => proof.missing);
    unresolved.push(...firstMissingProofs.filter(({ proof }) => !proof.missing)
      .map(({ locator }) => locator.threadId));

    if (deletionCandidates.length > 0) {
      await delay(MANAGED_THREAD_DELETE_CONFIRM_DELAY_MS);
      const secondSnapshot = await listManagedCodexThreadsExhaustively({
        client: fixedClient,
        managedCwd: fixedCwd,
        useStateDbOnly: false
      });
      const secondObservedIds = new Set([
        ...secondSnapshot.active.map(({ id }) => id),
        ...secondSnapshot.archived.map(({ id }) => id)
      ]);
      for (const { locator } of deletionCandidates) {
        if (secondObservedIds.has(locator.threadId)) {
          unresolved.push(locator.threadId);
          continue;
        }
        const secondProof = await readMissingProof(locator.threadId);
        if (!secondProof.missing) {
          unresolved.push(locator.threadId);
          continue;
        }
        const event = await markExternallyDeleted(locator.threadId, source);
        if (event) {
          deleted.push(locator.threadId);
          await publish(event);
        }
      }
    }

    for (const [threadId, alreadyUnarchived] of restorationRequests) {
      const result = await scheduleRestoration(threadId, { source, alreadyUnarchived });
      if (result.ok) restored.push(threadId);
      else restorationFailed.push(threadId);
    }
    const finishedAt = timestamp().iso;
    lastReconciledAt = finishedAt;
    return Object.freeze({
      version: 1,
      source,
      startedAt,
      finishedAt,
      activeObserved: firstSnapshot.active.length,
      archivedObserved: firstSnapshot.archived.length,
      archivedDetected: Object.freeze(archivedDetected),
      restored: Object.freeze(restored),
      restorationFailed: Object.freeze(restorationFailed),
      externallyDeleted: Object.freeze(deleted),
      unresolved: Object.freeze([...new Set(unresolved)])
    });
  };

  const launchReconcile = (source) => {
    if (reconcileFlight) return reconcileFlight;
    reconcileFlight = performReconcile(source)
      .catch((error) => {
        recordError('reconcile', error);
        throw error;
      })
      .finally(() => { reconcileFlight = null; });
    return reconcileFlight;
  };

  const reconcileOnce = () => launchReconcile('reconcile');

  const forceReconcile = (reason = 'explicit') => {
    const fixedReason = safeString(reason, 'force reconcile reason', 128);
    const result = forceSerial.then(async () => {
      if (reconcileFlight) {
        try {
          await reconcileFlight;
        } catch {
          // A forced pass still runs after a failed periodic pass.
        }
      }
      return launchReconcile(`force:${fixedReason}`);
    });
    forceSerial = result.then(() => undefined, () => undefined);
    return result;
  };

  const start = () => {
    if (running) return false;
    running = true;
    const created = [];
    try {
      for (const method of NOTIFICATION_METHODS) {
        const unsubscribe = fixedClient.subscribeNotifications(method, (notification, route) => (
          handleNotification(notification, route).catch((error) => {
            recordError('notification', error);
            return undefined;
          })
        ));
        if (typeof unsubscribe !== 'function') {
          throw new TypeError('notification subscription must return an unsubscribe function');
        }
        created.push(unsubscribe);
      }
      subscriptions = created;
      timer = setIntervalImpl(() => {
        if (!running || reconcileFlight) return;
        trackBackground(launchReconcile('timer'), 'timer_reconcile');
      }, MANAGED_THREAD_RECONCILE_INTERVAL_MS);
      return true;
    } catch (error) {
      running = false;
      for (const unsubscribe of created.reverse()) {
        try { unsubscribe(); } catch { /* best-effort subscription rollback */ }
      }
      subscriptions = [];
      throw error;
    }
  };

  const stop = () => {
    if (!running) return false;
    running = false;
    if (timer !== null) clearIntervalImpl(timer);
    timer = null;
    for (const unsubscribe of subscriptions.splice(0).reverse()) {
      try { unsubscribe(); } catch (error) { recordError('unsubscribe_notification', error); }
    }
    return true;
  };

  const whenIdle = async () => {
    for (;;) {
      const pending = [
        ...(reconcileFlight ? [reconcileFlight.catch(() => undefined)] : []),
        ...background
      ];
      if (pending.length === 0) {
        await locatorSerial;
        if (!reconcileFlight && background.size === 0) return;
        continue;
      }
      await Promise.all(pending);
    }
  };

  const getStatus = () => Object.freeze({
    version: 1,
    running,
    reconcileInFlight: reconcileFlight !== null,
    restoringCount: restorationFlights.size,
    backgroundCount: background.size,
    lastReconciledAt,
    lastError,
    lastEvent,
    terminalCommitCoordination: MANAGED_THREAD_TERMINAL_COMMIT_COORDINATION
  });

  return Object.freeze({
    start,
    stop,
    handleNotification,
    reconcileOnce,
    forceReconcile,
    whenIdle,
    getStatus
  });
};
