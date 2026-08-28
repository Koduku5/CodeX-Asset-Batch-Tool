import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  MANAGED_THREAD_ARCHIVE_DRAIN_THRESHOLD,
  MANAGED_THREAD_ARCHIVE_WINDOW_MS,
  MANAGED_THREAD_DELETE_CONFIRM_DELAY_MS,
  MANAGED_THREAD_RECONCILE_INTERVAL_MS,
  MANAGED_THREAD_TERMINAL_COMMIT_COORDINATION,
  createManagedThreadInterventionController
} from '../src/server/codex-app-server/managed-thread-intervention-controller.mjs';
import {
  createManagedThreadLocatorIndex
} from '../src/server/codex-app-server/managed-thread-locator-index.mjs';
import {
  createUnsupportedThreadPinAdapter
} from '../src/server/managed-codex-thread-lifecycle.mjs';

const MANAGED_CWD = 'D:\\managed-codex-workspace';
const ACTIVE_NAME = '【请勿操作】项目 [abcd]｜普通出图｜PRP-006｜运行中';

const binding = (threadId = 'thread-managed-1', overrides = {}) => ({
  threadId,
  projectId: 'project-a',
  projectRootIdentity: 'root-identity-a',
  lane: 'generation',
  executionId: 'execution-a',
  claimId: `claim-${threadId}`,
  turnId: 'turn-a',
  itemId: null,
  ...overrides
});

const makeClock = (initial = Date.parse('2026-08-28T02:00:00.000Z')) => {
  let milliseconds = initial;
  return Object.freeze({
    now: () => new Date(milliseconds),
    advance: (amount) => { milliseconds += amount; },
    get milliseconds() { return milliseconds; }
  });
};

const makeFixture = async (context, {
  pinAdapter = undefined,
  classifyThreadReadFailure = (error) => (
    error?.code === 'THREAD_NOT_FOUND' ? 'missing' : 'uncertain'
  ),
  readThread = undefined,
  listThreads = undefined,
  unarchiveThread = undefined,
  setThreadName = undefined,
  resolveActiveName = async () => ACTIVE_NAME,
  delay = undefined,
  clock = makeClock()
} = {}) => {
  const applicationStateRoot = await mkdtemp(path.join(
    os.tmpdir(),
    'ka-thread-intervention-'
  ));
  context.after(() => rm(applicationStateRoot, { recursive: true, force: true }));
  const locatorIndex = createManagedThreadLocatorIndex({
    applicationStateRoot,
    now: clock.now
  });
  const calls = [];
  const listeners = new Map();
  const unsubscribed = [];
  const timers = [];
  const clearedTimers = [];
  const events = [];
  const activeIds = new Set();
  const archivedIds = new Set();
  const client = {
    listThreads: listThreads ?? (async ({ archived }) => {
      calls.push(['list', archived]);
      return {
        data: [...(archived ? archivedIds : activeIds)].map((id) => ({ id })),
        nextCursor: null
      };
    }),
    readThread: readThread ?? (async (threadId) => {
      calls.push(['read', threadId]);
      return { thread: { id: threadId } };
    }),
    unarchiveThread: unarchiveThread ?? (async (threadId) => {
      calls.push(['unarchive', threadId]);
      archivedIds.delete(threadId);
      activeIds.add(threadId);
      return { thread: { id: threadId } };
    }),
    setThreadName: setThreadName ?? (async (threadId, name) => {
      calls.push(['name', threadId, name]);
    }),
    subscribeNotifications(method, listener) {
      calls.push(['subscribe', method]);
      listeners.set(method, listener);
      let active = true;
      return () => {
        if (!active) return false;
        active = false;
        unsubscribed.push(method);
        listeners.delete(method);
        return true;
      };
    }
  };
  const fixedPinAdapter = pinAdapter ?? {
    supported: true,
    async setPinned(threadId, pinned) {
      calls.push(['pin', threadId, pinned]);
    }
  };
  const controller = createManagedThreadInterventionController({
    client,
    locatorIndex,
    managedCwd: MANAGED_CWD,
    pinAdapter: fixedPinAdapter,
    resolveActiveName,
    classifyThreadReadFailure,
    onIntervention: async (event) => { events.push(event); },
    now: clock.now,
    delay: delay ?? (async (milliseconds) => {
      calls.push(['delay', milliseconds]);
      clock.advance(milliseconds);
    }),
    setIntervalImpl: (callback, milliseconds) => {
      const handle = { callback, milliseconds };
      timers.push(handle);
      return handle;
    },
    clearIntervalImpl: (handle) => { clearedTimers.push(handle); }
  });
  return {
    locatorIndex,
    controller,
    client,
    calls,
    listeners,
    unsubscribed,
    timers,
    clearedTimers,
    events,
    activeIds,
    archivedIds,
    clock
  };
};

test('same-connection archive notification marks, restores, and emits identity without business actions', async (context) => {
  const fixture = await makeFixture(context);
  await fixture.locatorIndex.bindLocator(binding());
  fixture.archivedIds.add(binding().threadId);
  assert.equal(fixture.controller.start(), true);

  const response = await fixture.listeners.get('thread/archived')({
    method: 'thread/archived',
    params: { threadId: binding().threadId }
  }, { threadId: binding().threadId });
  assert.equal(response.handled, true);
  assert.equal(response.event.kind, 'external_archive_detected');
  assert.equal(response.event.lifecycleState, 'externally_archived');
  assert.equal(response.event.claimId, binding().claimId);
  assert.equal(response.event.drainWorker, false);
  await fixture.controller.whenIdle();

  assert.equal(
    (await fixture.locatorIndex.readLocator(binding().threadId)).lifecycleState,
    'active'
  );
  assert.deepEqual(fixture.calls.filter(([method]) => [
    'unarchive', 'name', 'pin'
  ].includes(method)), [
    ['unarchive', binding().threadId],
    ['name', binding().threadId, ACTIVE_NAME],
    ['pin', binding().threadId, true]
  ]);
  assert.deepEqual(fixture.events.map(({ kind }) => kind), [
    'external_archive_detected',
    'thread_restored'
  ]);
  assert.deepEqual(Object.keys(fixture.controller).sort(), [
    'forceReconcile',
    'getStatus',
    'handleNotification',
    'reconcileOnce',
    'start',
    'stop',
    'whenIdle'
  ]);
  assert.equal(Object.hasOwn(fixture.controller, 'releaseCapacity'), false);
  assert.equal(Object.hasOwn(fixture.controller, 'requeue'), false);
  assert.equal(Object.hasOwn(fixture.controller, 'completeClaim'), false);
});

test('unarchive notification restores name and pin without issuing a second unarchive RPC', async (context) => {
  const fixture = await makeFixture(context);
  await fixture.locatorIndex.bindLocator(binding());
  await fixture.locatorIndex.updateLocatorLifecycle(binding().threadId, 'externally_archived');
  fixture.activeIds.add(binding().threadId);
  fixture.controller.start();

  const response = await fixture.listeners.get('thread/unarchived')({
    method: 'thread/unarchived',
    params: { thread: { id: binding().threadId } }
  }, { threadId: binding().threadId });
  assert.equal(response.event.kind, 'external_unarchive_detected');
  assert.equal(response.event.lifecycleState, 'restoring');
  await fixture.controller.whenIdle();

  assert.equal(fixture.calls.some(([method]) => method === 'unarchive'), false);
  assert.deepEqual(fixture.calls.filter(([method]) => ['name', 'pin'].includes(method)), [
    ['name', binding().threadId, ACTIVE_NAME],
    ['pin', binding().threadId, true]
  ]);
  assert.equal(
    (await fixture.locatorIndex.readLocator(binding().threadId)).lifecycleState,
    'active'
  );
});

test('unarchive notification also repairs an active locator when the archive signal was missed', async (context) => {
  const fixture = await makeFixture(context);
  await fixture.locatorIndex.bindLocator(binding());

  const response = await fixture.controller.handleNotification({
    method: 'thread/unarchived',
    params: { threadId: binding().threadId }
  }, { threadId: binding().threadId });
  assert.equal(response.handled, true);
  assert.equal(response.event.kind, 'external_unarchive_detected');
  assert.equal(response.event.lifecycleState, 'restoring');
  await fixture.controller.whenIdle();

  assert.equal(fixture.calls.some(([method]) => method === 'unarchive'), false);
  assert.equal(
    (await fixture.locatorIndex.readLocator(binding().threadId)).lifecycleState,
    'active'
  );
});

test('explicit delete notification immediately marks the locator without list or read proof', async (context) => {
  const fixture = await makeFixture(context);
  await fixture.locatorIndex.bindLocator(binding());
  fixture.controller.start();

  const response = await fixture.listeners.get('thread/deleted')({
    method: 'thread/deleted',
    params: { threadId: binding().threadId }
  }, { threadId: binding().threadId });

  assert.equal(response.event.kind, 'external_delete_detected');
  assert.equal(response.restorationScheduled, false);
  const locator = await fixture.locatorIndex.readLocator(binding().threadId);
  assert.equal(locator.lifecycleState, 'externally_deleted');
  assert.equal(locator.deletedDetectedAt, locator.updatedAt);
  assert.equal(fixture.calls.some(([method]) => method === 'list' || method === 'read'), false);
});

test('conflicting or malformed notification thread identities fail closed across projects', async (context) => {
  const fixture = await makeFixture(context);
  const projectA = binding('thread-project-a');
  const projectB = binding('thread-project-b', {
    projectId: 'project-b',
    projectRootIdentity: 'root-identity-b',
    executionId: 'execution-b'
  });
  await fixture.locatorIndex.bindLocator(projectA);
  await fixture.locatorIndex.bindLocator(projectB);

  const malformed = [
    [{
      method: 'thread/archived',
      params: { threadId: projectB.threadId }
    }, { threadId: projectA.threadId }],
    [{
      method: 'thread/deleted',
      params: {
        threadId: 17,
        thread: { id: projectA.threadId }
      }
    }, undefined],
    [{
      method: 'thread/unarchived',
      params: {
        threadId: projectA.threadId,
        turn: { threadId: projectB.threadId },
        item: { threadId: projectA.threadId }
      }
    }, undefined],
    [{
      method: 'thread/archived',
      params: { thread: 'not-an-object', threadId: projectA.threadId }
    }, undefined],
    [{ method: 'thread/archived', params: {} }, { threadId: projectA.threadId }]
  ];
  for (const [notification, route] of malformed) {
    const result = await fixture.controller.handleNotification(notification, route);
    assert.equal(result.handled, false);
    assert.equal(result.reason, 'thread_id_missing');
  }

  assert.equal(
    (await fixture.locatorIndex.readLocator(projectA.threadId)).lifecycleState,
    'active'
  );
  assert.equal(
    (await fixture.locatorIndex.readLocator(projectB.threadId)).lifecycleState,
    'active'
  );
  assert.deepEqual(fixture.events, []);
  assert.equal(fixture.calls.some(([method]) => [
    'list', 'read', 'unarchive', 'name', 'pin'
  ].includes(method)), false);
});

test('reconciliation restores a thread found only in the managed archived list', async (context) => {
  const pages = new Map([
    ['false:null', { data: [{ id: 'other-active' }], nextCursor: 'active-next' }],
    ['false:active-next', { data: [], nextCursor: null }],
    ['true:null', { data: [{ id: 'other-archived' }], nextCursor: 'archive-next' }],
    ['true:archive-next', { data: [{ id: binding().threadId }], nextCursor: null }]
  ]);
  const listCalls = [];
  const fixture = await makeFixture(context, {
    listThreads: async (params) => {
      listCalls.push(params);
      return pages.get(`${params.archived}:${params.cursor ?? 'null'}`);
    }
  });
  await fixture.locatorIndex.bindLocator(binding());

  const result = await fixture.controller.reconcileOnce();

  assert.deepEqual(result.archivedDetected, [binding().threadId]);
  assert.deepEqual(result.restored, [binding().threadId]);
  assert.equal(
    (await fixture.locatorIndex.readLocator(binding().threadId)).lifecycleState,
    'active'
  );
  assert.equal(listCalls.length, 4);
  assert.ok(listCalls.every(({ cwd, sourceKinds, useStateDbOnly }) => (
    cwd === MANAGED_CWD
      && sourceKinds.length === 1
      && sourceKinds[0] === 'appServer'
      && useStateDbOnly === false
  )));
});

test('silent deletion requires two absent list snapshots and two definitive read failures', async (context) => {
  let readCalls = 0;
  const fixture = await makeFixture(context, {
    readThread: async () => {
      readCalls += 1;
      throw Object.assign(new Error('not found'), {
        code: 'THREAD_NOT_FOUND',
        outcomeUnknown: false
      });
    }
  });
  await fixture.locatorIndex.bindLocator(binding());

  const result = await fixture.controller.reconcileOnce();

  assert.equal(readCalls, 2);
  assert.equal(fixture.calls.filter(([method]) => method === 'list').length, 4);
  assert.deepEqual(fixture.calls.filter(([method]) => method === 'delay'), [
    ['delay', MANAGED_THREAD_DELETE_CONFIRM_DELAY_MS]
  ]);
  assert.deepEqual(result.externallyDeleted, [binding().threadId]);
  assert.equal(
    (await fixture.locatorIndex.readLocator(binding().threadId)).lifecycleState,
    'externally_deleted'
  );
});

test('uncertain read failures and a second-snapshot reappearance never prove deletion', async (context) => {
  await context.test('transport uncertainty overrides even an optimistic missing classifier', async (subtest) => {
    const fixture = await makeFixture(subtest, {
      classifyThreadReadFailure: () => 'missing',
      readThread: async () => {
        throw Object.assign(new Error('connection lost'), {
          code: 'APP_SERVER_PROCESS_EXITED',
          outcomeUnknown: true
        });
      }
    });
    await fixture.locatorIndex.bindLocator(binding());
    const result = await fixture.controller.reconcileOnce();
    assert.deepEqual(result.externallyDeleted, []);
    assert.deepEqual(result.unresolved, [binding().threadId]);
    assert.equal(fixture.calls.some(([method]) => method === 'delay'), false);
    assert.equal(
      (await fixture.locatorIndex.readLocator(binding().threadId)).lifecycleState,
      'active'
    );
  });

  await context.test('thread reappears in the second complete list snapshot', async (subtest) => {
    let listCalls = 0;
    let readCalls = 0;
    const fixture = await makeFixture(subtest, {
      listThreads: async ({ archived }) => {
        listCalls += 1;
        const secondSnapshot = listCalls > 2;
        return {
          data: secondSnapshot && !archived ? [{ id: binding().threadId }] : [],
          nextCursor: null
        };
      },
      readThread: async () => {
        readCalls += 1;
        throw Object.assign(new Error('not found'), {
          code: 'THREAD_NOT_FOUND', outcomeUnknown: false
        });
      }
    });
    await fixture.locatorIndex.bindLocator(binding());
    const result = await fixture.controller.reconcileOnce();
    assert.equal(readCalls, 1);
    assert.deepEqual(result.externallyDeleted, []);
    assert.deepEqual(result.unresolved, [binding().threadId]);
    assert.equal(
      (await fixture.locatorIndex.readLocator(binding().threadId)).lifecycleState,
      'active'
    );
  });
});

test('three archive incidents inside sixty seconds request worker drain without persisting counters', async (context) => {
  const fixture = await makeFixture(context);
  await fixture.locatorIndex.bindLocator(binding());
  fixture.controller.start();

  for (let index = 0; index < MANAGED_THREAD_ARCHIVE_DRAIN_THRESHOLD; index += 1) {
    fixture.archivedIds.add(binding().threadId);
    await fixture.listeners.get('thread/archived')({
      method: 'thread/archived', params: { threadId: binding().threadId }
    }, { threadId: binding().threadId });
    await fixture.controller.whenIdle();
    fixture.clock.advance(20_000);
  }

  const archiveEvents = fixture.events.filter(({ kind }) => kind === 'external_archive_detected');
  assert.deepEqual(archiveEvents.map(({ drainWorker }) => drainWorker), [false, false, true]);
  assert.ok(MANAGED_THREAD_ARCHIVE_WINDOW_MS > 40_000);
  assert.equal(
    (await fixture.locatorIndex.readLocator(binding().threadId)).lifecycleState,
    'draining'
  );
  const documentEntry = await fixture.locatorIndex.readLocator(binding().threadId);
  assert.equal(Object.hasOwn(documentEntry, 'archiveCount'), false);
  assert.equal(Object.hasOwn(documentEntry, 'drainWorker'), false);
});

test('archive incident history is memory-only and is not claimed after controller restart', async (context) => {
  const fixture = await makeFixture(context);
  await fixture.locatorIndex.bindLocator(binding());
  fixture.controller.start();
  for (let index = 0; index < 2; index += 1) {
    await fixture.listeners.get('thread/archived')({
      method: 'thread/archived', params: { threadId: binding().threadId }
    }, { threadId: binding().threadId });
    await fixture.controller.whenIdle();
    fixture.clock.advance(10_000);
  }
  fixture.controller.stop();

  const restartedEvents = [];
  const restarted = createManagedThreadInterventionController({
    client: fixture.client,
    locatorIndex: fixture.locatorIndex,
    managedCwd: MANAGED_CWD,
    pinAdapter: { supported: true, setPinned: async () => {} },
    resolveActiveName: async () => ACTIVE_NAME,
    onIntervention: async (event) => restartedEvents.push(event),
    now: fixture.clock.now,
    delay: async () => {},
    setIntervalImpl: () => ({}),
    clearIntervalImpl: () => {}
  });
  await restarted.handleNotification({
    method: 'thread/archived', params: { threadId: binding().threadId }
  }, { threadId: binding().threadId });
  await restarted.whenIdle();
  assert.equal(
    restartedEvents.find(({ kind }) => kind === 'external_archive_detected').drainWorker,
    false
  );
  assert.equal(
    (await fixture.locatorIndex.readLocator(binding().threadId)).lifecycleState,
    'active'
  );
});

test('pin restoration is best-effort after unarchive and name recovery', async (context) => {
  await context.test('current unsupported App Server restores without calling a pin RPC', async (subtest) => {
    const fixture = await makeFixture(subtest, {
      pinAdapter: createUnsupportedThreadPinAdapter()
    });
    await fixture.locatorIndex.bindLocator(binding());
    const response = await fixture.controller.handleNotification({
      method: 'thread/archived', params: { threadId: binding().threadId }
    }, { threadId: binding().threadId });
    assert.equal(response.event.lifecycleState, 'externally_archived');
    await fixture.controller.whenIdle();
    assert.equal(
      (await fixture.locatorIndex.readLocator(binding().threadId)).lifecycleState,
      'active'
    );
    assert.deepEqual(fixture.calls.filter(([method]) => ['unarchive', 'name', 'pin'].includes(method)), [
      ['unarchive', binding().threadId],
      ['name', binding().threadId, ACTIVE_NAME]
    ]);
    assert.equal(fixture.events.some(({ kind }) => kind === 'thread_restored'), true);
    assert.equal(fixture.events.some(({ kind }) => kind === 'restoration_failed'), false);
  });

  await context.test('pin RPC failure records a warning but still marks the restored thread active', async (subtest) => {
    const fixture = await makeFixture(subtest, {
      pinAdapter: {
        supported: true,
        async setPinned() {
          throw Object.assign(new Error('pin failed'), { code: 'PIN_FAILED' });
        }
      }
    });
    await fixture.locatorIndex.bindLocator(binding());
    await fixture.controller.handleNotification({
      method: 'thread/archived', params: { threadId: binding().threadId }
    }, { threadId: binding().threadId });
    await fixture.controller.whenIdle();
    assert.equal(
      (await fixture.locatorIndex.readLocator(binding().threadId)).lifecycleState,
      'active'
    );
    assert.deepEqual(fixture.calls.filter(([method]) => [
      'unarchive', 'name'
    ].includes(method)), [
      ['unarchive', binding().threadId],
      ['name', binding().threadId, ACTIVE_NAME]
    ]);
    assert.equal(fixture.events.some(({ kind }) => kind === 'thread_restored'), true);
    assert.equal(fixture.controller.getStatus().lastError.stage, 'restore_thread_pin');
    assert.equal(fixture.controller.getStatus().lastError.code, 'PIN_FAILED');
  });
});

test('reconcile restores archived managed threads when pinning is unsupported', async (context) => {
  const fixture = await makeFixture(context, {
    pinAdapter: createUnsupportedThreadPinAdapter()
  });
  await fixture.locatorIndex.bindLocator(binding());
  fixture.archivedIds.add(binding().threadId);

  const result = await fixture.controller.reconcileOnce();
  const status = fixture.controller.getStatus();

  assert.deepEqual(result.restored, [binding().threadId]);
  assert.deepEqual(result.restorationFailed, []);
  assert.equal(status.lastError, null);
  assert.equal(
    status.terminalCommitCoordination,
    MANAGED_THREAD_TERMINAL_COMMIT_COORDINATION
  );
  assert.equal(
    status.terminalCommitCoordination,
    'production_must_stop_and_await_idle_before_terminal_commit'
  );
});

test('restoration is single-flight for concurrent archive and unarchive observations', async (context) => {
  let releaseUnarchive;
  let markUnarchiveStarted;
  const unarchiveStarted = new Promise((resolve) => { markUnarchiveStarted = resolve; });
  const unarchiveRelease = new Promise((resolve) => { releaseUnarchive = resolve; });
  let unarchiveCalls = 0;
  const fixture = await makeFixture(context, {
    unarchiveThread: async () => {
      unarchiveCalls += 1;
      markUnarchiveStarted();
      await unarchiveRelease;
    }
  });
  await fixture.locatorIndex.bindLocator(binding());

  await fixture.controller.handleNotification({
    method: 'thread/archived', params: { threadId: binding().threadId }
  }, { threadId: binding().threadId });
  await unarchiveStarted;
  await fixture.controller.handleNotification({
    method: 'thread/unarchived', params: { threadId: binding().threadId }
  }, { threadId: binding().threadId });
  assert.equal(unarchiveCalls, 1);
  releaseUnarchive();
  await fixture.controller.whenIdle();
  assert.equal(unarchiveCalls, 1);
  assert.equal(
    (await fixture.locatorIndex.readLocator(binding().threadId)).lifecycleState,
    'active'
  );
});

test('start and stop own three subscriptions and an exact five-second timer; force runs a fresh pass', async (context) => {
  const fixture = await makeFixture(context);
  assert.equal(fixture.controller.start(), true);
  assert.equal(fixture.controller.start(), false);
  assert.deepEqual(fixture.calls.filter(([method]) => method === 'subscribe'), [
    ['subscribe', 'thread/archived'],
    ['subscribe', 'thread/unarchived'],
    ['subscribe', 'thread/deleted']
  ]);
  assert.equal(fixture.timers.length, 1);
  assert.equal(fixture.timers[0].milliseconds, MANAGED_THREAD_RECONCILE_INTERVAL_MS);

  fixture.timers[0].callback();
  await fixture.controller.whenIdle();
  const timerListCalls = fixture.calls.filter(([method]) => method === 'list').length;
  assert.equal(timerListCalls, 2);
  const forced = await fixture.controller.forceReconcile('reconnect');
  assert.equal(forced.source, 'force:reconnect');
  assert.equal(fixture.calls.filter(([method]) => method === 'list').length, 4);
  const finalCommit = await fixture.controller.forceReconcile('final_commit');
  assert.equal(finalCommit.source, 'force:final_commit');
  assert.equal(fixture.calls.filter(([method]) => method === 'list').length, 6);

  assert.equal(fixture.controller.stop(), true);
  assert.equal(fixture.controller.stop(), false);
  assert.deepEqual(fixture.unsubscribed.sort(), [
    'thread/archived', 'thread/deleted', 'thread/unarchived'
  ]);
  assert.deepEqual(fixture.clearedTimers, fixture.timers);
  assert.equal(fixture.controller.getStatus().running, false);
});
