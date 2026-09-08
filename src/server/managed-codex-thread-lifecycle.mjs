import {
  MANAGED_CODEX_WARNING_PREFIX,
  buildManagedWarningPrefixedInput
} from './managed-codex-workspace/thread-display.mjs';

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;
const MAX_IDENTIFIER_LENGTH = 512;
const MAX_NAME_LENGTH = 120;
const MAX_CWD_LENGTH = 32_767;
const MAX_CURSOR_LENGTH = 8_192;
const DEFAULT_PAGE_LIMIT = 100;
const DEFAULT_MAX_PAGES = 1_000;

export { MANAGED_CODEX_WARNING_PREFIX };

const isRecord = (value) => value !== null && typeof value === 'object'
  && !Array.isArray(value);

const cloneValue = (value, label) => {
  try {
    return structuredClone(value);
  } catch (error) {
    throw new TypeError(`${label} must be structured-cloneable`, { cause: error });
  }
};

const controlSafeString = (value, label, maxLength) => {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength
    || CONTROL_CHARACTERS.test(value)) {
    throw new TypeError(`${label} must be a non-empty control-safe string`);
  }
  return value;
};

const controlSafeName = (value, label) => {
  if (typeof value !== 'string' || value.length === 0
    || Array.from(value).length > MAX_NAME_LENGTH || CONTROL_CHARACTERS.test(value)) {
    throw new TypeError(`${label} must be a non-empty control-safe string`);
  }
  return value;
};

const requiredId = (value, label = 'threadId') => (
  controlSafeString(value, label, MAX_IDENTIFIER_LENGTH)
);

const requireInterface = (value, methods, label) => {
  if (!isRecord(value) || methods.some((method) => typeof value[method] !== 'function')) {
    throw new TypeError(`${label} must implement ${methods.join(' and ')}`);
  }
  return value;
};

const safeErrorSummary = (stage, error) => Object.freeze({
  stage,
  code: typeof error?.code === 'string' ? error.code : null,
  message: typeof error?.message === 'string' ? error.message : String(error)
});

export class ManagedCodexThreadLifecycleError extends Error {
  constructor(code, message, { cause, details, state, scope } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'ManagedCodexThreadLifecycleError';
    this.code = code;
    this.details = Object.freeze(isRecord(details) ? { ...details } : {});
    if (state !== undefined) this.state = state;
    if (scope !== undefined) this.scope = scope;
  }
}

export class ManagedCodexTurnStartError extends ManagedCodexThreadLifecycleError {
  constructor(cause, {
    code = 'CODEX_MANAGED_TURN_START_FAILED',
    message = '托管线程已完成登记，但 Codex turn/start 未能返回可证明结果',
    threadId,
    turnId = null,
    attemptIdentity,
    disposeTurnObservers,
    disposeManagedThreadProtection,
    outcomeUnknown = cause?.outcomeUnknown === true,
    protectionPersisted = null,
    pinMayBeSet = false,
    cleanupOwnership = undefined,
    cleanupErrors = []
  }) {
    super(
      code,
      message,
      {
        cause,
        details: {
          threadId,
          turnId,
          outcomeUnknown,
          protectionPersisted,
          cleanupErrors,
          transportCode: typeof cause?.code === 'string' ? cause.code : null,
          method: typeof cause?.method === 'string' ? cause.method : 'turn/start',
          requestId: Number.isSafeInteger(cause?.requestId) || typeof cause?.requestId === 'string'
            ? cause.requestId
            : null
        }
      }
    );
    this.name = 'ManagedCodexTurnStartError';
    this.threadId = threadId;
    this.turnId = turnId;
    this.attemptIdentity = Object.freeze(cloneValue(attemptIdentity, 'attempt identity'));
    this.outcomeUnknown = outcomeUnknown;
    this.protectionPersisted = protectionPersisted;
    this.cleanupErrors = Object.freeze(cloneValue(cleanupErrors, 'cleanup errors'));
    this.method = typeof cause?.method === 'string' ? cause.method : 'turn/start';
    this.requestId = Number.isSafeInteger(cause?.requestId) || typeof cause?.requestId === 'string'
      ? cause.requestId
      : null;
    this.runtimeGeneration = typeof cause?.runtimeGeneration === 'string'
      ? cause.runtimeGeneration
      : null;
    this.connectionEpoch = Number.isSafeInteger(cause?.connectionEpoch)
      || typeof cause?.connectionEpoch === 'string'
      ? cause.connectionEpoch
      : null;
    this.cleanupOwnership = Object.freeze(cleanupOwnership ?? {
      threadId,
      turnId,
      turnKnownStarted: turnId !== null,
      named: true,
      pinned: pinMayBeSet,
      invocationRegistered: true,
      observerDisposerOwnedByCaller: true,
      threadProtectionActive: true,
      threadProtectionDisposerOwnedByCaller: true
    });
    this.disposeTurnObservers = disposeTurnObservers;
    this.disposeManagedThreadProtection = disposeManagedThreadProtection;
  }
}

export const createUnsupportedThreadPinAdapter = () => Object.freeze({
  supported: false,
  code: 'CODEX_THREAD_PINNING_UNSUPPORTED',
  async setPinned() {
    throw new ManagedCodexThreadLifecycleError(
      'CODEX_THREAD_PINNING_UNSUPPORTED',
      '当前 Codex App Server 协议不支持托管线程置顶'
    );
  }
});

const requirePinAdapter = (pinAdapter) => {
  if (!isRecord(pinAdapter) || typeof pinAdapter.supported !== 'boolean'
    || (pinAdapter.supported === true && typeof pinAdapter.setPinned !== 'function')) {
    throw new TypeError(
      'pinAdapter must declare supported and implement setPinned when supported'
    );
  }
  return pinAdapter;
};

export const prependManagedCodexWarning = (input) => {
  const cloned = cloneValue(input, 'turn input');
  if (!Array.isArray(cloned) || cloned.length === 0) {
    throw new TypeError('turn input must be a non-empty array');
  }
  if (isRecord(cloned[0]) && cloned[0].type === 'text'
    && typeof cloned[0].text === 'string') {
    cloned[0] = {
      ...cloned[0],
      text: buildManagedWarningPrefixedInput(cloned[0].text)
    };
    return cloned;
  }
  return [{ type: 'text', text: MANAGED_CODEX_WARNING_PREFIX }, ...cloned];
};

const normalizeTurnOptions = (options) => {
  const value = cloneValue(options ?? {}, 'turn options');
  if (!isRecord(value)) throw new TypeError('turn options must be an object');
  const allowed = new Set(['model', 'effort', 'outputSchema']);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new TypeError(`turn options contains unknown field: ${key}`);
  }
  for (const field of ['model', 'effort']) {
    if (value[field] !== undefined) controlSafeString(value[field], field, 256);
  }
  if (value.outputSchema !== undefined) {
    const validateJson = (entry, seen = new Set(), depth = 0) => {
      if (depth > 64) throw new TypeError('outputSchema exceeds the JSON nesting limit');
      if (entry === null || typeof entry === 'string' || typeof entry === 'boolean') return;
      if (typeof entry === 'number') {
        if (!Number.isFinite(entry)) throw new TypeError('outputSchema contains a non-finite number');
        return;
      }
      if (typeof entry !== 'object') throw new TypeError('outputSchema must contain only JSON values');
      if (seen.has(entry)) throw new TypeError('outputSchema must not contain cycles');
      seen.add(entry);
      if (Array.isArray(entry)) {
        for (const item of entry) validateJson(item, seen, depth + 1);
      } else {
        const prototype = Object.getPrototypeOf(entry);
        if (prototype !== Object.prototype && prototype !== null) {
          throw new TypeError('outputSchema must contain only plain JSON objects');
        }
        for (const item of Object.values(entry)) validateJson(item, seen, depth + 1);
      }
      seen.delete(entry);
    };
    validateJson(value.outputSchema);
  }
  return value;
};

const wrapObserverDisposer = (dispose) => {
  if (typeof dispose !== 'function') {
    throw new TypeError('beforeTurnStart must resolve to a disposer function');
  }
  let disposed = false;
  let disposeFlight = null;
  return async () => {
    if (disposed) return false;
    if (disposeFlight) return disposeFlight;
    disposeFlight = (async () => {
      await dispose();
      disposed = true;
      return true;
    })();
    try {
      return await disposeFlight;
    } finally {
      if (!disposed) disposeFlight = null;
    }
  };
};

const notificationThreadId = (notification, route) => {
  const params = isRecord(notification?.params) ? notification.params : {};
  const candidates = [
    route?.threadId,
    params.threadId,
    params.thread?.id,
    params.turn?.threadId,
    params.item?.threadId
  ].filter((candidate) => typeof candidate === 'string' && candidate.length > 0);
  if (candidates.length === 0 || candidates.some((candidate) => candidate !== candidates[0])) {
    return null;
  }
  return candidates[0];
};

const createManagedThreadProtection = ({
  client,
  pinAdapter,
  threadId,
  activeName
}) => {
  let accepting = true;
  let restoreFlight = null;
  let restoreStage = null;
  let restorePending = false;
  let lastRestoreError = null;
  let stopFlight = null;
  const pinWarnings = [];

  const scheduleRestore = () => {
    if (!accepting) return null;
    if (restoreFlight !== null) {
      // RPC completion is not proof that the server-side unarchive has not
      // already taken effect. Every accepted archive during a flight therefore
      // queues one serial, idempotent restoration pass.
      restorePending = true;
      return restoreFlight;
    }
    let flight;
    flight = (async () => {
      do {
        restorePending = false;
        try {
          restoreStage = 'unarchive_thread';
          await client.unarchiveThread(threadId);
          restoreStage = 'restore_thread_name';
          await client.setThreadName(threadId, activeName);
          if (pinAdapter.supported === true) {
            restoreStage = 'restore_thread_pin';
            try {
              await pinAdapter.setPinned(threadId, true);
            } catch (error) {
              pinWarnings.push(safeErrorSummary('restore_thread_pin', error));
            }
          }
          lastRestoreError = null;
        } catch (error) {
          lastRestoreError = safeErrorSummary(restoreStage, error);
        }
      // stopAndDrain rejects new notifications via accepting=false, but must
      // still exhaust every restoration request accepted before that point.
      } while (restorePending);
      return lastRestoreError === null;
    })().finally(() => {
      restoreStage = null;
      if (restoreFlight === flight) restoreFlight = null;
    });
    restoreFlight = flight;
    return flight;
  };

  const unsubscribe = client.subscribeNotifications(
    Object.freeze({ method: 'thread/archived', threadId }),
    (notification, route) => {
      if (!accepting || notification?.method !== 'thread/archived'
        || notificationThreadId(notification, route) !== threadId) {
        return;
      }
      // The notification router must not serialize later archive events behind
      // this RPC sequence. The guard owns and drains the exact single flight.
      void scheduleRestore();
    }
  );
  if (typeof unsubscribe !== 'function') {
    throw new TypeError('thread archive protection must return an unsubscribe function');
  }

  const stopAndDrain = () => {
    if (stopFlight !== null) return stopFlight;
    accepting = false;
    stopFlight = (async () => {
      const cleanupErrors = [];
      try {
        unsubscribe();
      } catch (error) {
        cleanupErrors.push(safeErrorSummary('unsubscribe_thread_protection', error));
      }
      const activeRestore = restoreFlight;
      if (activeRestore !== null) await activeRestore;
      if (lastRestoreError !== null) cleanupErrors.push(lastRestoreError);
      if (cleanupErrors.length > 0) {
        throw new ManagedCodexThreadLifecycleError(
          'CODEX_MANAGED_THREAD_PROTECTION_CLEANUP_FAILED',
          '托管线程的人为归档保护未能完成安全收尾',
          { details: { threadId, cleanupErrors } }
        );
      }
      return true;
    })();
    return stopFlight;
  };

  return Object.freeze({
    stopAndDrain,
    readPinWarnings: () => Object.freeze([...pinWarnings])
  });
};

const threadIdFromStartResponse = (response) => {
  const threadId = response?.thread?.id;
  try {
    return requiredId(threadId);
  } catch (cause) {
    throw new ManagedCodexThreadLifecycleError(
      'CODEX_THREAD_START_RESPONSE_INVALID',
      'Codex thread/start did not return one valid thread identity',
      { cause }
    );
  }
};

const turnIdFromStartResponse = (response) => {
  try {
    return requiredId(response?.turn?.id, 'turnId');
  } catch (cause) {
    throw new ManagedCodexThreadLifecycleError(
      'CODEX_TURN_START_RESPONSE_INVALID',
      'Codex turn/start did not return one valid turn identity',
      { cause }
    );
  }
};

const isUncertainThreadStart = (error) => error?.outcomeUnknown === true
  && error?.method === 'thread/start';

const threadIdSetFromSnapshot = (snapshot) => new Set([
  ...snapshot.active.map(({ id }) => requiredId(id)),
  ...snapshot.archived.map(({ id }) => requiredId(id))
]);

const newThreadsFromSnapshot = (snapshot, baselineIds) => {
  const threads = [];
  const observed = new Set();
  for (const thread of [...snapshot.active, ...snapshot.archived]) {
    const threadId = requiredId(thread.id);
    if (baselineIds.has(threadId)) continue;
    if (observed.has(threadId)) {
      throw new ManagedCodexThreadLifecycleError(
        'CODEX_THREAD_START_RECONCILIATION_UNSTABLE',
        'Codex thread/start 对账在活动和归档列表中重复观察到同一新线程'
      );
    }
    observed.add(threadId);
    threads.push(thread);
  }
  return threads;
};

const createSerialGate = () => {
  let tail = Promise.resolve();
  return async (operation) => {
    const previous = tail;
    let release;
    tail = new Promise((resolve) => { release = resolve; });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  };
};

const THREAD_START_COORDINATOR = Symbol('managed Codex thread/start coordinator');

// One coordinator belongs to the desktop-wide managed workspace, not to an
// App Server connection epoch.  Keeping it explicit lets a replacement client
// reconcile an uncertain old-epoch request without opening a second
// thread/start flight or silently clearing a global poison condition.
export const createManagedCodexThreadStartCoordinator = () => {
  const withFlight = createSerialGate();
  let poison = null;
  return Object.freeze({
    [THREAD_START_COORDINATOR]: true,
    withFlight,
    readPoison: () => poison,
    markPoison: (value) => {
      if (poison === null) poison = Object.freeze(cloneValue(value, 'thread start poison'));
      return poison;
    }
  });
};

export const isManagedCodexThreadStartCoordinator = (value) => (
  isRecord(value) && value[THREAD_START_COORDINATOR] === true
    && typeof value.withFlight === 'function'
    && typeof value.readPoison === 'function'
    && typeof value.markPoison === 'function'
);

const requireThreadStartCoordinator = (value) => {
  if (!isManagedCodexThreadStartCoordinator(value)) {
    throw new TypeError('threadStartCoordinator must be created by createManagedCodexThreadStartCoordinator');
  }
  return value;
};

const cleanupEmptyThread = async ({ client, pinAdapter, threadId, pinMayBeSet }) => {
  const errors = [];
  if (pinMayBeSet) {
    try {
      await pinAdapter.setPinned(threadId, false);
    } catch (error) {
      errors.push(safeErrorSummary('unpin_empty_thread', error));
    }
  }
  try {
    await client.archiveThread(threadId);
  } catch (error) {
    errors.push(safeErrorSummary('archive_empty_thread', error));
  }
  return errors;
};

const preparationFailure = async ({
  code,
  message,
  cause,
  client,
  attemptLedger,
  pinAdapter,
  threadId,
  pinMayBeSet,
  disposeManagedThreadProtection = null,
  failureStage
}) => {
  const cleanupErrors = [];
  if (failureStage !== 'record_thread_id'
    && typeof attemptLedger.recordThreadPreparationFailure === 'function') {
    try {
      await attemptLedger.recordThreadPreparationFailure({
        threadId,
        failureStage,
        failureCode: code
      });
    } catch (error) {
      cleanupErrors.push(safeErrorSummary('record_preparation_failure', error));
    }
  }
  let protectionStopped = true;
  if (disposeManagedThreadProtection !== null) {
    try {
      await disposeManagedThreadProtection();
    } catch (error) {
      protectionStopped = false;
      cleanupErrors.push(safeErrorSummary('stop_thread_protection', error));
    }
  }
  if (protectionStopped) {
    cleanupErrors.push(...await cleanupEmptyThread({
      client, pinAdapter, threadId, pinMayBeSet
    }));
  }
  const failure = new ManagedCodexThreadLifecycleError(code, message, {
    cause,
    details: { threadId, cleanupErrors }
  });
  if (!protectionStopped) {
    failure.protectedRecovery = true;
    failure.threadId = threadId;
    failure.disposeManagedThreadProtection = disposeManagedThreadProtection;
    failure.cleanupOwnership = Object.freeze({
      threadId,
      turnId: null,
      turnKnownStarted: false,
      threadProtectionCleanupIncomplete: true,
      threadProtectionDisposerOwnedByCaller: true
    });
  }
  return failure;
};

const validateClient = (client) => requireInterface(client, [
  'startThread',
  'setThreadName',
  'startTurn',
  'archiveThread',
  'unarchiveThread',
  'listThreads',
  'subscribeNotifications'
], 'Codex App Server client');

const validateAttemptLedger = (attemptLedger) => requireInterface(attemptLedger, [
  'recordThreadId',
  'recordInvocationRegistered',
  'recordThreadReconciliation',
  'isThreadBound',
  'recordTurnStarted',
  'recordTurnStartFailure',
  'recordTurnStartUncertain'
], 'attempt ledger');

export const createManagedCodexThreadLifecycle = ({
  client,
  managedCwd,
  attemptLedger,
  threadStartCoordinator,
  pinAdapter = createUnsupportedThreadPinAdapter(),
  beforeTurnStart,
  getReconciliationClient = async () => client,
  now = () => Date.now()
} = {}) => {
  const fixedClient = validateClient(client);
  const fixedCwd = controlSafeString(managedCwd, 'managedCwd', MAX_CWD_LENGTH);
  const fixedLedger = validateAttemptLedger(attemptLedger);
  const fixedThreadStartCoordinator = requireThreadStartCoordinator(threadStartCoordinator);
  if (typeof beforeTurnStart !== 'function') {
    throw new TypeError('beforeTurnStart must be a function');
  }
  if (typeof getReconciliationClient !== 'function') {
    throw new TypeError('getReconciliationClient must be a function');
  }
  if (typeof now !== 'function') throw new TypeError('now must be a function');
  const withThreadStartFlight = fixedThreadStartCoordinator.withFlight;
  const activeThreadProtections = new Map();

  const installManagedThreadProtection = ({ threadId, activeName, fixedPinAdapter }) => {
    if (activeThreadProtections.has(threadId)) {
      throw new ManagedCodexThreadLifecycleError(
        'CODEX_MANAGED_THREAD_PROTECTION_DUPLICATE',
        '同一托管线程不能登记两个活动归档保护器',
        { details: { threadId } }
      );
    }
    const protection = createManagedThreadProtection({
      client: fixedClient,
      pinAdapter: fixedPinAdapter,
      threadId,
      activeName
    });
    const entry = { protection, dispose: null };
    let disposed = false;
    let disposeFlight = null;
    entry.dispose = async () => {
      if (disposed) return false;
      if (disposeFlight !== null) return disposeFlight;
      disposeFlight = (async () => {
        await protection.stopAndDrain();
        disposed = true;
        if (activeThreadProtections.get(threadId) === entry) {
          activeThreadProtections.delete(threadId);
        }
        return true;
      })();
      return disposeFlight;
    };
    activeThreadProtections.set(threadId, entry);
    return entry;
  };

  const readNow = () => {
    const value = now();
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new TypeError('now must return a non-negative safe integer timestamp');
    }
    return value;
  };

  const assertThreadStartsAvailable = () => {
    const poison = fixedThreadStartCoordinator.readPoison();
    if (!poison) return;
    throw new ManagedCodexThreadLifecycleError(
      'CODEX_MANAGED_THREAD_LIFECYCLE_POISONED',
      '托管线程创建结果未能完成权威绑定，当前生命周期已阻止继续创建线程',
      {
        details: poison,
        state: 'environment_blocked',
        scope: 'global'
      }
    );
  };

  const bindStartedThread = async ({ threadId, reconciled, attemptIdentity }) => {
    try {
      const bound = await fixedLedger.recordThreadId(Object.freeze({
        attemptIdentity: cloneValue(attemptIdentity, 'attempt identity'),
        threadId,
        cwd: fixedCwd,
        reconciled
      }));
      if (bound === false) {
        const refusal = new Error('authoritative attempt ledger refused thread compare-and-bind');
        refusal.code = 'CODEX_MANAGED_THREAD_BIND_REFUSED';
        throw refusal;
      }
    } catch (cause) {
      const poison = fixedThreadStartCoordinator.markPoison({
        threadId,
        attemptIdentity: Object.freeze(cloneValue(attemptIdentity, 'attempt identity')),
        retainedForRecovery: true,
        failure: safeErrorSummary('record_thread_id', cause)
      });
      throw new ManagedCodexThreadLifecycleError(
        'CODEX_MANAGED_THREAD_LEDGER_FAILED',
        '托管线程身份无法完成权威 compare-and-bind；线程已保留并等待恢复',
        {
          cause,
          details: poison,
          state: 'environment_blocked',
          scope: 'global'
        }
      );
    }
    return Object.freeze({ threadId, reconciled });
  };

  const reconcileCreatedThread = async ({
    baseline,
    requestStartedAtMs,
    attemptIdentity,
    trigger
  }) => {
    let observed;
    try {
      const reconciliationClient = requireInterface(
        await getReconciliationClient(Object.freeze({
          trigger,
          attemptIdentity: cloneValue(attemptIdentity, 'attempt identity')
        })),
        ['listThreads'],
        'reconciliation Codex App Server client'
      );
      observed = await listManagedCodexThreadsExhaustively({
        client: reconciliationClient,
        managedCwd: fixedCwd,
        useStateDbOnly: false
      });
    } catch (cause) {
      throw new ManagedCodexThreadLifecycleError(
        'CODEX_THREAD_START_RECONCILIATION_FAILED',
        'Codex thread/start 不确定结果无法完成权威列表对账',
        { cause }
      );
    }
    const observedAtMs = readNow();
    const baselineIds = threadIdSetFromSnapshot(baseline);
    const requestStartedAtSeconds = Math.floor(requestStartedAtMs / 1_000);
    const observedAtSeconds = Math.floor(observedAtMs / 1_000);
    const newThreads = newThreadsFromSnapshot(observed, baselineIds);
    const eligible = [];
    for (const thread of newThreads) {
      if (thread.cwd !== fixedCwd || thread.source !== 'appServer'
        || !Number.isSafeInteger(thread.createdAt)
        || thread.createdAt < requestStartedAtSeconds
        || thread.createdAt > observedAtSeconds) {
        continue;
      }
      let alreadyBound;
      try {
        alreadyBound = await fixedLedger.isThreadBound(thread.id);
      } catch (cause) {
        throw new ManagedCodexThreadLifecycleError(
          'CODEX_THREAD_START_RECONCILIATION_PROOF_FAILED',
          '无法从权威 attempt ledger 证明候选线程未被占用',
          { cause, details: { threadId: thread.id } }
        );
      }
      if (alreadyBound !== true && alreadyBound !== false) {
        throw new ManagedCodexThreadLifecycleError(
          'CODEX_THREAD_START_RECONCILIATION_PROOF_FAILED',
          '权威 attempt ledger 必须明确返回线程是否已绑定',
          { details: { threadId: thread.id } }
        );
      }
      if (!alreadyBound) eligible.push(thread);
    }
    if (eligible.length === 0) {
      throw new ManagedCodexThreadLifecycleError(
        'CODEX_THREAD_START_RECONCILIATION_NOT_FOUND',
        'Codex thread/start 不确定结果没有符合 cwd、来源、创建窗口和绑定栅栏的唯一新线程',
        { cause: trigger, details: { observedNewCount: newThreads.length } }
      );
    }
    if (eligible.length !== 1) {
      throw new ManagedCodexThreadLifecycleError(
        'CODEX_THREAD_START_RECONCILIATION_AMBIGUOUS',
        'Codex thread/start 不确定结果对应多个可接受的新线程',
        { cause: trigger, details: { candidateCount: eligible.length } }
      );
    }
    const candidate = eligible[0];
    const evidence = Object.freeze({
      version: 1,
      attemptIdentity: cloneValue(attemptIdentity, 'attempt identity'),
      threadId: candidate.id,
      cwd: fixedCwd,
      source: 'appServer',
      createdAt: candidate.createdAt,
      requestStartedAtMs,
      observedAtMs,
      baselineThreadIds: Object.freeze([...baselineIds].sort()),
      triggerCode: typeof trigger?.code === 'string' ? trigger.code : null
    });
    try {
      await fixedLedger.recordThreadReconciliation(evidence);
    } catch (cause) {
      throw new ManagedCodexThreadLifecycleError(
        'CODEX_THREAD_START_RECONCILIATION_EVIDENCE_FAILED',
        'Codex thread/start 对账证据无法写入权威 attempt ledger',
        { cause, details: { threadId: candidate.id } }
      );
    }
    return candidate.id;
  };

  const startManagedThread = (attemptIdentity, developerInstructions) => withThreadStartFlight(async () => {
    assertThreadStartsAvailable();
    const baseline = await listManagedCodexThreadsExhaustively({
      client: fixedClient,
      managedCwd: fixedCwd,
      useStateDbOnly: false
    });
    const requestStartedAtMs = readNow();
    let response;
    let threadId;
    let reconciled;
    try {
      response = await fixedClient.startThread({
        cwd: fixedCwd,
        ...(developerInstructions === undefined ? {} : { developerInstructions })
      });
    } catch (error) {
      if (!isUncertainThreadStart(error)) throw error;
      threadId = await reconcileCreatedThread({
        baseline,
        requestStartedAtMs,
        attemptIdentity,
        trigger: error
      });
      reconciled = true;
    }
    if (threadId === undefined) {
      try {
        threadId = threadIdFromStartResponse(response);
        if (threadIdSetFromSnapshot(baseline).has(threadId)) {
          throw new ManagedCodexThreadLifecycleError(
            'CODEX_THREAD_START_RESPONSE_NOT_NEW',
            'Codex thread/start returned a thread already present before the request'
          );
        }
        reconciled = false;
      } catch (error) {
        threadId = await reconcileCreatedThread({
          baseline,
          requestStartedAtMs,
          attemptIdentity,
          trigger: error
        });
        reconciled = true;
      }
    }
    return bindStartedThread({ threadId, reconciled, attemptIdentity });
  });

  const startInvocation = async ({
    attemptIdentity,
    activeName,
    input,
    developerInstructions,
    turnOptions = {}
  } = {}) => {
    const fixedPinAdapter = requirePinAdapter(pinAdapter);
    const fixedAttemptIdentity = cloneValue(attemptIdentity, 'attempt identity');
    if (!isRecord(fixedAttemptIdentity)) throw new TypeError('attempt identity must be an object');
    const fixedActiveName = controlSafeName(activeName, 'activeName');
    const fixedDeveloperInstructions = developerInstructions === undefined
      ? undefined
      : buildManagedWarningPrefixedInput(developerInstructions);
    const fixedInput = fixedDeveloperInstructions === undefined
      ? prependManagedCodexWarning(input)
      : cloneValue(input, 'turn input');
    if (!Array.isArray(fixedInput)) throw new TypeError('turn input must be an array');
    const fixedTurnOptions = normalizeTurnOptions(turnOptions);

    const { threadId, reconciled } = await startManagedThread(
      fixedAttemptIdentity, fixedDeveloperInstructions
    );
    let threadProtection;
    try {
      threadProtection = installManagedThreadProtection({
        threadId,
        activeName: fixedActiveName,
        fixedPinAdapter
      });
    } catch (cause) {
      throw await preparationFailure({
        code: 'CODEX_MANAGED_THREAD_PROTECTION_FAILED',
        message: '托管线程未能建立精确的人为归档保护，已阻止派发',
        cause,
        client: fixedClient,
        attemptLedger: fixedLedger,
        pinAdapter: fixedPinAdapter,
        threadId,
        pinMayBeSet: false,
        failureStage: 'protect_thread'
      });
    }
    const disposeManagedThreadProtection = threadProtection.dispose;

    try {
      await fixedClient.setThreadName(threadId, fixedActiveName);
    } catch (cause) {
      throw await preparationFailure({
        code: 'CODEX_MANAGED_THREAD_NAME_FAILED',
        message: '托管线程未能设置“请勿操作”名称，已阻止派发',
        cause,
        client: fixedClient,
        attemptLedger: fixedLedger,
        pinAdapter: fixedPinAdapter,
        threadId,
        pinMayBeSet: false,
        disposeManagedThreadProtection,
        failureStage: 'set_thread_name'
      });
    }

    let pinMayBeSet = false;
    let pinWarning = null;
    if (fixedPinAdapter.supported === true) {
      pinMayBeSet = true;
      try {
        await fixedPinAdapter.setPinned(threadId, true);
      } catch (error) {
        pinWarning = safeErrorSummary('pin_thread', error);
      }
    }

    try {
      await fixedLedger.recordInvocationRegistered(Object.freeze({
        attemptIdentity: cloneValue(fixedAttemptIdentity, 'attempt identity'),
        threadId,
        cwd: fixedCwd
      }));
    } catch (cause) {
      throw await preparationFailure({
        code: 'CODEX_INVOCATION_REGISTRATION_FAILED',
        message: '托管调用无法在 turn/start 前持久化 invocation_registered',
        cause,
        client: fixedClient,
        attemptLedger: fixedLedger,
        pinAdapter: fixedPinAdapter,
        threadId,
        pinMayBeSet,
        disposeManagedThreadProtection,
        failureStage: 'record_invocation_registered'
      });
    }

    let disposeTurnObservers;
    try {
      disposeTurnObservers = wrapObserverDisposer(await beforeTurnStart(Object.freeze({
        threadId,
        attemptIdentity: cloneValue(fixedAttemptIdentity, 'attempt identity')
      })));
    } catch (cause) {
      throw await preparationFailure({
        code: 'CODEX_BEFORE_TURN_START_FAILED',
        message: '托管线程无法在 turn/start 前完成事件监听登记',
        cause,
        client: fixedClient,
        attemptLedger: fixedLedger,
        pinAdapter: fixedPinAdapter,
        threadId,
        pinMayBeSet,
        disposeManagedThreadProtection,
        failureStage: 'before_turn_start'
      });
    }

    let turn;
    try {
      turn = await fixedClient.startTurn({
        ...fixedTurnOptions,
        threadId,
        input: fixedInput
      });
    } catch (cause) {
      const provenRejection = cause?.outcomeUnknown === false
        && cause?.method === 'turn/start';
      if (provenRejection) {
        const cleanupErrors = [];
        let failurePersisted = false;
        try {
          await fixedLedger.recordTurnStartFailure({
            attemptIdentity: cloneValue(fixedAttemptIdentity, 'attempt identity'),
            threadId,
            failureCode: typeof cause?.code === 'string' ? cause.code : null,
            requestId: Number.isSafeInteger(cause?.requestId) || typeof cause?.requestId === 'string'
              ? cause.requestId
              : null
          });
          failurePersisted = true;
        } catch (error) {
          cleanupErrors.push(safeErrorSummary('record_turn_start_failure', error));
        }
        let threadProtectionStopped = true;
        try {
          await disposeManagedThreadProtection();
        } catch (error) {
          threadProtectionStopped = false;
          cleanupErrors.push(safeErrorSummary('stop_thread_protection', error));
        }
        if (threadProtectionStopped) {
          cleanupErrors.push(...await cleanupEmptyThread({
            client: fixedClient,
            pinAdapter: fixedPinAdapter,
            threadId,
            pinMayBeSet
          }));
        }
        try {
          await disposeTurnObservers();
        } catch (error) {
          cleanupErrors.push(safeErrorSummary('dispose_turn_observers', error));
        }
        const managedError = new ManagedCodexTurnStartError(cause, {
          code: 'CODEX_MANAGED_TURN_START_REJECTED',
          message: 'Codex 已明确拒绝 turn/start，托管空线程已进入安全清理',
          threadId,
          attemptIdentity: fixedAttemptIdentity,
          disposeTurnObservers,
          disposeManagedThreadProtection,
          outcomeUnknown: false,
          protectionPersisted: failurePersisted,
          pinMayBeSet,
          cleanupErrors,
          cleanupOwnership: {
            threadId,
            turnId: null,
            turnKnownStarted: false,
            named: true,
            pinned: cleanupErrors.some(({ stage }) => stage === 'unpin_empty_thread'),
            archived: threadProtectionStopped
              && !cleanupErrors.some(({ stage }) => stage === 'archive_empty_thread'),
            invocationRegistered: true,
            threadProtectionActive: !threadProtectionStopped,
            threadProtectionDisposerOwnedByCaller: !threadProtectionStopped,
            observerDisposerOwnedByCaller: cleanupErrors.some(
              ({ stage }) => stage === 'dispose_turn_observers'
            )
          }
        });
        if (!threadProtectionStopped) managedError.protectedRecovery = true;
        throw managedError;
      }
      let protectionPersisted = false;
      let protectionError = null;
      try {
        await fixedLedger.recordTurnStartUncertain({
          attemptIdentity: cloneValue(fixedAttemptIdentity, 'attempt identity'),
          threadId,
          lifecycleState: 'turn_start_uncertain',
          failureCode: typeof cause?.code === 'string' ? cause.code : null,
          requestId: Number.isSafeInteger(cause?.requestId) || typeof cause?.requestId === 'string'
            ? cause.requestId
            : null,
          runtimeGeneration: typeof cause?.runtimeGeneration === 'string'
            ? cause.runtimeGeneration
            : null,
          connectionEpoch: Number.isSafeInteger(cause?.connectionEpoch)
            || typeof cause?.connectionEpoch === 'string'
            ? cause.connectionEpoch
            : null
        });
        protectionPersisted = true;
      } catch (error) {
        protectionError = error;
      }
      const managedError = new ManagedCodexTurnStartError(cause, {
        threadId,
        attemptIdentity: fixedAttemptIdentity,
        disposeTurnObservers,
        disposeManagedThreadProtection,
        outcomeUnknown: true,
        protectionPersisted,
        pinMayBeSet,
        cleanupErrors: protectionError
          ? [safeErrorSummary('record_turn_start_uncertain', protectionError)]
          : []
      });
      if (protectionError) managedError.protectionError = protectionError;
      throw managedError;
    }
    let turnId;
    try {
      turnId = turnIdFromStartResponse(turn);
    } catch (cause) {
      let protectionPersisted = false;
      let protectionError = null;
      try {
        await fixedLedger.recordTurnStartUncertain({
          attemptIdentity: cloneValue(fixedAttemptIdentity, 'attempt identity'),
          threadId,
          lifecycleState: 'turn_start_uncertain',
          failureCode: cause.code,
          requestId: null,
          runtimeGeneration: null,
          connectionEpoch: null
        });
        protectionPersisted = true;
      } catch (error) {
        protectionError = error;
      }
      const managedError = new ManagedCodexTurnStartError(cause, {
        threadId,
        attemptIdentity: fixedAttemptIdentity,
        disposeTurnObservers,
        disposeManagedThreadProtection,
        outcomeUnknown: true,
        protectionPersisted,
        pinMayBeSet,
        cleanupErrors: protectionError
          ? [safeErrorSummary('record_turn_start_uncertain', protectionError)]
          : []
      });
      if (protectionError) managedError.protectionError = protectionError;
      throw managedError;
    }
    try {
      await fixedLedger.recordTurnStarted({
        attemptIdentity: cloneValue(fixedAttemptIdentity, 'attempt identity'),
        threadId,
        turnId
      });
    } catch (cause) {
      let protectionPersisted = false;
      let protectionError = null;
      try {
        await fixedLedger.recordTurnStartUncertain({
          attemptIdentity: cloneValue(fixedAttemptIdentity, 'attempt identity'),
          threadId,
          turnId,
          lifecycleState: 'turn_id_persist_failed',
          failureCode: 'CODEX_TURN_START_LEDGER_FAILED',
          requestId: null,
          runtimeGeneration: null,
          connectionEpoch: null
        });
        protectionPersisted = true;
      } catch (error) {
        protectionError = error;
      }
      throw new ManagedCodexTurnStartError(cause, {
        code: 'CODEX_TURN_START_LEDGER_FAILED',
        message: 'Codex turn 已启动，但 turnId 无法写入权威 attempt ledger',
        threadId,
        turnId,
        attemptIdentity: fixedAttemptIdentity,
        disposeTurnObservers,
        disposeManagedThreadProtection,
        outcomeUnknown: false,
        protectionPersisted,
        pinMayBeSet,
        cleanupErrors: protectionError
          ? [safeErrorSummary('record_turn_start_uncertain', protectionError)]
          : []
      });
    }
    return Object.freeze({
      threadId,
      turnId,
      turn,
      reconciled,
      disposeTurnObservers,
      disposeManagedThreadProtection,
      pinWarning
    });
  };

  const finalizeInvocation = async ({
    threadId,
    terminalName,
    businessCommitted,
    capacityReleased
  } = {}) => {
    const fixedPinAdapter = requirePinAdapter(pinAdapter);
    const fixedThreadId = requiredId(threadId);
    const fixedTerminalName = controlSafeName(terminalName, 'terminalName');
    if (businessCommitted !== true || capacityReleased !== true) {
      throw new ManagedCodexThreadLifecycleError(
        'CODEX_THREAD_TERMINAL_PROOF_REQUIRED',
        '只有业务落库完成且容量已释放后才能结束托管线程',
        { details: { businessCommitted, capacityReleased } }
      );
    }

    const cleanupErrors = [];
    const protectionEntry = activeThreadProtections.get(fixedThreadId) ?? null;
    const pinWarnings = [];
    let archived = false;
    if (protectionEntry !== null) {
      try {
        await protectionEntry.dispose();
      } catch (error) {
        cleanupErrors.push(safeErrorSummary('thread_protection', error));
      }
      pinWarnings.push(...protectionEntry.protection.readPinWarnings());
    }
    for (const [stage, operation] of [
      ...(fixedPinAdapter.supported === true
        ? [['unpin', () => fixedPinAdapter.setPinned(fixedThreadId, false)]]
        : []),
      ['terminal_rename', () => fixedClient.setThreadName(fixedThreadId, fixedTerminalName)],
      ['archive', () => fixedClient.archiveThread(fixedThreadId)]
    ]) {
      if (cleanupErrors.length > 0) break;
      try {
        await operation();
        if (stage === 'archive') archived = true;
      } catch (error) {
        const summary = safeErrorSummary(stage, error);
        if (stage === 'unpin') {
          pinWarnings.push(summary);
        } else {
          cleanupErrors.push(summary);
          break;
        }
      }
    }

    if (archived && typeof fixedLedger.recordThreadArchived === 'function') {
      try {
        await fixedLedger.recordThreadArchived({ threadId: fixedThreadId });
      } catch (error) {
        cleanupErrors.push(safeErrorSummary('record_thread_archived', error));
      }
    }
    if (cleanupErrors.length > 0 && typeof fixedLedger.recordThreadCleanupFailure === 'function') {
      try {
        await fixedLedger.recordThreadCleanupFailure({
          threadId: fixedThreadId,
          cleanupErrors: cloneValue(cleanupErrors, 'cleanup errors')
        });
      } catch (error) {
        cleanupErrors.push(safeErrorSummary('record_cleanup_failure', error));
      }
    }
    return Object.freeze({
      threadId: fixedThreadId,
      businessCommitted: true,
      capacityReleased: true,
      cleanupComplete: cleanupErrors.length === 0,
      cleanupErrors: Object.freeze(cleanupErrors),
      pinWarnings: Object.freeze(pinWarnings)
    });
  };

  return Object.freeze({
    startInvocation,
    finalizeInvocation,
    get managedCwd() { return fixedCwd; }
  });
};

const validateListResponse = (response, archived, limit) => {
  if (!isRecord(response) || !Array.isArray(response.data)
    || response.data.length > limit
    || !(response.nextCursor === null || typeof response.nextCursor === 'string')) {
    throw new ManagedCodexThreadLifecycleError(
      'CODEX_THREAD_LIST_RESPONSE_INVALID',
      `Codex ${archived ? 'archived' : 'active'} thread/list 返回了未知分页结构`
    );
  }
  const data = response.data.map((thread) => {
    if (!isRecord(thread)) {
      throw new ManagedCodexThreadLifecycleError(
        'CODEX_THREAD_LIST_RESPONSE_INVALID',
        'Codex thread/list 返回了无效线程条目'
      );
    }
    requiredId(thread.id);
    return cloneValue(thread, 'thread list entry');
  });
  if (typeof response.nextCursor === 'string') {
    controlSafeString(response.nextCursor, 'nextCursor', MAX_CURSOR_LENGTH);
  }
  return { data, nextCursor: response.nextCursor };
};

const listArchiveState = async ({
  client,
  cwd,
  archived,
  limit,
  maxPages,
  useStateDbOnly
}) => {
  const results = [];
  const threadIds = new Set();
  const cursors = new Set();
  let cursor;
  for (let page = 0; ; page += 1) {
    if (page >= maxPages) {
      throw new ManagedCodexThreadLifecycleError(
        'CODEX_THREAD_LIST_PAGE_LIMIT_EXCEEDED',
        'Codex thread/list 在安全页数上限内未完成，不能把部分结果当作不存在',
        { details: { archived, maxPages } }
      );
    }
    let response;
    try {
      response = await client.listThreads({
        ...(cursor === undefined ? {} : { cursor }),
        limit,
        sourceKinds: ['appServer'],
        archived,
        cwd,
        useStateDbOnly
      });
    } catch (cause) {
      throw new ManagedCodexThreadLifecycleError(
        'CODEX_THREAD_LIST_FAILED',
        'Codex thread/list 对账失败，不能把查询失败当作线程不存在',
        { cause, details: { archived, cursor: cursor ?? null } }
      );
    }
    const pageResult = validateListResponse(response, archived, limit);
    for (const thread of pageResult.data) {
      if (threadIds.has(thread.id)) {
        throw new ManagedCodexThreadLifecycleError(
          'CODEX_THREAD_LIST_DUPLICATE_THREAD',
          'Codex thread/list 分页返回了重复线程，不能接受不稳定快照',
          { details: { archived, threadId: thread.id } }
        );
      }
      threadIds.add(thread.id);
      results.push(thread);
    }
    if (pageResult.nextCursor === null) return Object.freeze(results);
    if (cursors.has(pageResult.nextCursor)) {
      throw new ManagedCodexThreadLifecycleError(
        'CODEX_THREAD_LIST_CURSOR_CYCLE',
        'Codex thread/list 返回了重复分页游标，不能把循环结果当作不存在',
        { details: { archived } }
      );
    }
    cursors.add(pageResult.nextCursor);
    cursor = pageResult.nextCursor;
  }
};

export const listManagedCodexThreadsExhaustively = async ({
  client,
  managedCwd,
  limit = DEFAULT_PAGE_LIMIT,
  maxPages = DEFAULT_MAX_PAGES,
  useStateDbOnly = false
} = {}) => {
  const fixedClient = requireInterface(client, ['listThreads'], 'Codex App Server client');
  const fixedCwd = controlSafeString(managedCwd, 'managedCwd', MAX_CWD_LENGTH);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > DEFAULT_PAGE_LIMIT) {
    throw new TypeError('limit must be an integer between 1 and 100');
  }
  if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > DEFAULT_MAX_PAGES) {
    throw new TypeError(`maxPages must be an integer between 1 and ${DEFAULT_MAX_PAGES}`);
  }
  if (typeof useStateDbOnly !== 'boolean') throw new TypeError('useStateDbOnly must be boolean');
  const active = await listArchiveState({
    client: fixedClient,
    cwd: fixedCwd,
    archived: false,
    limit,
    maxPages,
    useStateDbOnly
  });
  const archived = await listArchiveState({
    client: fixedClient,
    cwd: fixedCwd,
    archived: true,
    limit,
    maxPages,
    useStateDbOnly
  });
  const activeIds = new Set(active.map(({ id }) => id));
  const crossStateDuplicate = archived.find(({ id }) => activeIds.has(id));
  if (crossStateDuplicate) {
    throw new ManagedCodexThreadLifecycleError(
      'CODEX_THREAD_LIST_STATE_CONFLICT',
      'Codex thread/list 同时把一个线程报告为活动和归档，不能接受不稳定快照',
      { details: { threadId: crossStateDuplicate.id } }
    );
  }
  return Object.freeze({ active, archived });
};
