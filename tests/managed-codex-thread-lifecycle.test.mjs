import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MANAGED_CODEX_WARNING_PREFIX,
  createManagedCodexThreadLifecycle,
  createManagedCodexThreadStartCoordinator,
  listManagedCodexThreadsExhaustively
} from '../src/server/managed-codex-thread-lifecycle.mjs';

const MANAGED_CWD = 'C:\\Users\\tester\\AppData\\Local\\KA Asset Batch\\KA后台任务-请勿操作';
const ACTIVE_NAME = '【请勿操作】项目A [f99d]｜普通出图｜PRP-006｜运行中';

const createLifecycleHarness = (overrides = {}) => {
  const calls = [];
  const protectionEvents = [];
  const subscriptions = new Set();
  const client = {
    startThread: async (params) => {
      calls.push(['thread/start', params]);
      return { thread: { id: 'thread-1' } };
    },
    setThreadName: async (threadId, name) => {
      calls.push(['thread/name/set', threadId, name]);
    },
    startTurn: async (params) => {
      calls.push(['turn/start', params]);
      return { turn: { id: 'turn-1' } };
    },
    archiveThread: async (threadId) => {
      calls.push(['thread/archive', threadId]);
    },
    unarchiveThread: async (threadId) => {
      protectionEvents.push(['thread/unarchive', threadId]);
    },
    subscribeNotifications: (filter, listener) => {
      const subscription = { filter, listener, active: true };
      subscriptions.add(subscription);
      protectionEvents.push(['subscribe', filter]);
      return () => {
        if (!subscription.active) return false;
        subscription.active = false;
        subscriptions.delete(subscription);
        protectionEvents.push(['unsubscribe', filter]);
        return true;
      };
    },
    listThreads: async () => ({ data: [], nextCursor: null }),
    generateImage: async () => { throw new Error('must never be called by lifecycle cleanup'); },
    ...overrides.client
  };
  const attemptLedger = {
    recordThreadId: async (record) => { calls.push(['ledger/thread', record]); },
    recordInvocationRegistered: async (record) => {
      calls.push(['ledger/invocation_registered', record]);
    },
    recordThreadPreparationFailure: async (record) => {
      calls.push(['ledger/preparation_failed', record]);
    },
    recordThreadReconciliation: async (record) => {
      calls.push(['ledger/thread_reconciliation', record]);
    },
    isThreadBound: async (threadId) => {
      calls.push(['ledger/is_thread_bound', threadId]);
      return false;
    },
    recordTurnStarted: async (record) => { calls.push(['ledger/turn_started', record]); },
    recordTurnStartFailure: async (record) => {
      calls.push(['ledger/turn_start_failure', record]);
    },
    recordTurnStartUncertain: async (record) => {
      calls.push(['ledger/turn_start_uncertain', record]);
    },
    recordThreadArchived: async (record) => { calls.push(['ledger/archived', record]); },
    recordThreadCleanupFailure: async (record) => {
      calls.push(['ledger/cleanup_failed', record]);
    },
    ...overrides.attemptLedger
  };
  const pinAdapter = overrides.pinAdapter ?? {
    supported: true,
    setPinned: async (threadId, pinned) => {
      calls.push(['pin', threadId, pinned]);
    }
  };
  const beforeTurnStart = overrides.beforeTurnStart ?? (async (context) => {
    calls.push(['beforeTurnStart', context]);
    return async () => { calls.push(['disposeTurnObservers', context.threadId]); };
  });
  const threadStartCoordinator = overrides.threadStartCoordinator
    ?? createManagedCodexThreadStartCoordinator();
  const lifecycle = createManagedCodexThreadLifecycle({
    client,
    managedCwd: MANAGED_CWD,
    attemptLedger,
    threadStartCoordinator,
    pinAdapter,
    beforeTurnStart,
    ...(overrides.getReconciliationClient
      ? { getReconciliationClient: overrides.getReconciliationClient }
      : {}),
    ...(overrides.now ? { now: overrides.now } : {})
  });
  return {
    lifecycle,
    client,
    attemptLedger,
    pinAdapter,
    threadStartCoordinator,
    calls,
    protectionEvents,
    subscriptions
  };
};

test('managed invocation records thread identity, names, pins, registers, then starts one warned turn', async () => {
  const harness = createLifecycleHarness();
  const result = await harness.lifecycle.startInvocation({
    attemptIdentity: { projectId: 'project-a', claimId: 'claim-1' },
    activeName: ACTIVE_NAME,
    input: [{ type: 'text', text: '请生成资产。' }],
    turnOptions: { model: 'gpt-5.6-sol' }
  });

  assert.equal(result.threadId, 'thread-1');
  assert.equal(result.reconciled, false);
  assert.deepEqual([...harness.subscriptions].map(({ filter }) => filter), [{
    method: 'thread/archived',
    threadId: 'thread-1'
  }]);
  assert.deepEqual(harness.calls.map((call) => call[0]), [
    'thread/start',
    'ledger/thread',
    'thread/name/set',
    'pin',
    'ledger/invocation_registered',
    'beforeTurnStart',
    'turn/start',
    'ledger/turn_started'
  ]);
  assert.deepEqual(harness.calls[0][1], { cwd: MANAGED_CWD });
  assert.equal(harness.calls[1][1].threadId, 'thread-1');
  assert.equal(harness.calls[1][1].attemptIdentity.projectId, 'project-a');
  const turnStarts = harness.calls.filter(([method]) => method === 'turn/start');
  assert.equal(turnStarts.length, 1);
  assert.deepEqual(turnStarts[0][1], {
    model: 'gpt-5.6-sol',
    threadId: 'thread-1',
    input: [{
      type: 'text',
      text: `${MANAGED_CODEX_WARNING_PREFIX}\n\n请生成资产。`
    }]
  });
  assert.equal(result.turnId, 'turn-1');
  assert.deepEqual(harness.calls.at(-1)[1], {
    attemptIdentity: { projectId: 'project-a', claimId: 'claim-1' },
    threadId: 'thread-1',
    turnId: 'turn-1'
  });
  assert.equal(await result.disposeTurnObservers(), true);
  assert.equal(await result.disposeTurnObservers(), false);
  assert.equal(harness.calls.at(-1)[0], 'disposeTurnObservers');
});

test('background invocation keeps its payload and management warning out of user messages', async () => {
  const harness = createLifecycleHarness();
  const developerInstructions = 'PRIVATE_PAYLOAD\nOnly execute the prepared request.';
  const result = await harness.lifecycle.startInvocation({
    attemptIdentity: { projectId: 'project-a', claimId: 'claim-private' },
    activeName: ACTIVE_NAME,
    input: [],
    developerInstructions
  });
  assert.deepEqual(harness.calls.find(([method]) => method === 'thread/start')[1], {
    cwd: MANAGED_CWD,
    developerInstructions: `${MANAGED_CODEX_WARNING_PREFIX}\n\n${developerInstructions}`
  });
  assert.deepEqual(harness.calls.find(([method]) => method === 'turn/start')[1], {
    threadId: result.threadId,
    input: []
  });
  assert.equal(harness.calls.find(([method]) => method === 'ledger/turn_started')[1].turnId, result.turnId);
  await result.disposeTurnObservers();
});

test('empty or malformed background instructions cannot create a managed thread', async () => {
  for (const developerInstructions of ['', null, 'bad\u0000payload']) {
    const harness = createLifecycleHarness();
    await assert.rejects(harness.lifecycle.startInvocation({
      attemptIdentity: { claimId: 'claim-private' }, activeName: ACTIVE_NAME,
      input: [], developerInstructions
    }));
    assert.equal(harness.calls.length, 0);
  }
});

test('managed names use the same Unicode code-point limit as the production title builder', async () => {
  const activeName = `【请勿操作】${'😀'.repeat(80)}｜运行中`;
  const terminalName = `【已完成】${'😀'.repeat(80)}`;
  assert.equal(Array.from(activeName).length <= 120, true);
  assert.equal(activeName.length > 120, true, 'fixture must exceed 120 UTF-16 units');
  const harness = createLifecycleHarness();
  const invocation = await harness.lifecycle.startInvocation({
    attemptIdentity: { claimId: 'claim-unicode-title' },
    activeName,
    input: [{ type: 'text', text: 'draw' }]
  });
  const finalized = await harness.lifecycle.finalizeInvocation({
    threadId: invocation.threadId,
    terminalName,
    businessCommitted: true,
    capacityReleased: true
  });
  assert.equal(finalized.cleanupComplete, true);
});

test('exact archive protection restores once and drains before intentional terminal archive', async () => {
  let releaseUnarchive;
  const unarchiveGate = new Promise((resolve) => { releaseUnarchive = resolve; });
  let unarchiveCalls = 0;
  let harness;
  harness = createLifecycleHarness({
    client: {
      unarchiveThread: async (threadId) => {
        unarchiveCalls += 1;
        harness.protectionEvents.push(['thread/unarchive', threadId]);
        await unarchiveGate;
      }
    }
  });
  const invocation = await harness.lifecycle.startInvocation({
    attemptIdentity: { claimId: 'claim-archive-race' },
    activeName: ACTIVE_NAME,
    input: [{ type: 'text', text: 'draw' }]
  });
  const subscription = [...harness.subscriptions][0];
  const archived = {
    method: 'thread/archived',
    params: { thread: { id: invocation.threadId } }
  };
  subscription.listener(archived, { method: 'thread/archived', threadId: invocation.threadId });
  subscription.listener(archived, { method: 'thread/archived', threadId: invocation.threadId });
  await Promise.resolve();
  assert.equal(unarchiveCalls, 1, 'duplicate notifications must not start concurrent restores');

  const terminalName = '【已完成】项目A [f99d]｜普通出图｜PRP-006';
  const finalizing = harness.lifecycle.finalizeInvocation({
    threadId: invocation.threadId,
    terminalName,
    businessCommitted: true,
    capacityReleased: true
  });
  await Promise.resolve();
  assert.equal(
    harness.calls.some(([kind, , name]) => kind === 'thread/name/set' && name === terminalName),
    false,
    'terminal mutation must wait for the active restoration flight'
  );
  assert.equal(harness.calls.some(([kind]) => kind === 'thread/archive'), false);

  releaseUnarchive();
  const finalized = await finalizing;
  assert.equal(finalized.cleanupComplete, true);
  assert.deepEqual(
    harness.calls.filter(([kind]) => kind === 'thread/name/set').map(([, , name]) => name),
    [ACTIVE_NAME, ACTIVE_NAME, ACTIVE_NAME, terminalName]
  );
  assert.equal(harness.subscriptions.size, 0, 'guard must unsubscribe before terminal archive');
  assert.equal(harness.calls.filter(([kind]) => kind === 'thread/archive').length, 1);

  subscription.listener(archived, { method: 'thread/archived', threadId: invocation.threadId });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(unarchiveCalls, 2, 'a stale listener must not undo the intentional archive');
});

test('a second archive after unarchive is replayed without running concurrent restorations', async () => {
  let releaseFirstRestoreName;
  let markFirstRestoreName;
  const firstRestoreNameGate = new Promise((resolve) => { releaseFirstRestoreName = resolve; });
  const firstRestoreNameStarted = new Promise((resolve) => { markFirstRestoreName = resolve; });
  let unarchiveCalls = 0;
  let nameCalls = 0;
  let harness;
  harness = createLifecycleHarness({
    client: {
      unarchiveThread: async (threadId) => {
        unarchiveCalls += 1;
        harness.protectionEvents.push(['thread/unarchive', threadId]);
      },
      setThreadName: async (threadId, name) => {
        nameCalls += 1;
        harness.calls.push(['thread/name/set', threadId, name]);
        if (nameCalls === 2) {
          markFirstRestoreName();
          await firstRestoreNameGate;
        }
      }
    }
  });
  const invocation = await harness.lifecycle.startInvocation({
    attemptIdentity: { claimId: 'claim-rearchive' },
    activeName: ACTIVE_NAME,
    input: [{ type: 'text', text: 'draw' }]
  });
  const subscription = [...harness.subscriptions][0];
  const archived = {
    method: 'thread/archived',
    params: { threadId: invocation.threadId }
  };
  const route = { method: 'thread/archived', threadId: invocation.threadId };
  subscription.listener(archived, route);
  await firstRestoreNameStarted;
  subscription.listener(archived, route);
  const finalizing = harness.lifecycle.finalizeInvocation({
    threadId: invocation.threadId,
    terminalName: '【已完成】项目A [f99d]｜普通出图｜PRP-006',
    businessCommitted: true,
    capacityReleased: true
  });
  await Promise.resolve();
  assert.equal(harness.calls.some(([kind]) => kind === 'thread/archive'), false);
  releaseFirstRestoreName();
  const finalized = await finalizing;

  assert.equal(unarchiveCalls, 2, 'the post-unarchive event must schedule one serial replay');
  assert.equal(nameCalls, 4, 'both accepted restorations must drain before terminal rename');
  assert.equal(finalized.cleanupComplete, true);
});

test('archive restoration failure is protected cleanup and cannot be bypassed by finalization', async () => {
  let harness;
  harness = createLifecycleHarness({
    client: {
      unarchiveThread: async (threadId) => {
        harness.protectionEvents.push(['thread/unarchive', threadId]);
        throw new Error('unarchive failed');
      }
    }
  });
  const invocation = await harness.lifecycle.startInvocation({
    attemptIdentity: { claimId: 'claim-archive-failure' },
    activeName: ACTIVE_NAME,
    input: [{ type: 'text', text: 'draw' }]
  });
  const subscription = [...harness.subscriptions][0];
  subscription.listener({
    method: 'thread/archived',
    params: { threadId: invocation.threadId }
  }, { method: 'thread/archived', threadId: invocation.threadId });
  await new Promise((resolve) => setImmediate(resolve));

  const finalized = await harness.lifecycle.finalizeInvocation({
    threadId: invocation.threadId,
    terminalName: '【已完成】项目A [f99d]｜普通出图｜PRP-006',
    businessCommitted: true,
    capacityReleased: true
  });
  assert.equal(finalized.cleanupComplete, false);
  assert.deepEqual(finalized.cleanupErrors.map(({ stage }) => stage), ['thread_protection']);
  assert.equal(harness.calls.filter(([kind]) => kind === 'thread/name/set').length, 1);
  assert.equal(harness.calls.some(([kind]) => kind === 'thread/archive'), false);
  assert.equal(
    harness.calls.some(([kind]) => kind === 'ledger/cleanup_failed'),
    true
  );
});

test('name remains mandatory while pinning is best-effort', async (t) => {
  await t.test('name failure', async () => {
    const harness = createLifecycleHarness({
      client: {
        setThreadName: async (threadId, name) => {
          harness.calls.push(['thread/name/set', threadId, name]);
          throw new Error('name rejected');
        }
      }
    });
    await assert.rejects(
      harness.lifecycle.startInvocation({
        attemptIdentity: { claimId: 'claim-name' },
        activeName: ACTIVE_NAME,
        input: [{ type: 'text', text: 'draw' }]
      }),
      ({ code }) => code === 'CODEX_MANAGED_THREAD_NAME_FAILED'
    );
    assert.deepEqual(harness.calls.map((call) => call[0]), [
      'thread/start', 'ledger/thread', 'thread/name/set',
      'ledger/preparation_failed', 'thread/archive'
    ]);
    assert.deepEqual(harness.calls[3][1], {
      threadId: 'thread-1',
      failureStage: 'set_thread_name',
      failureCode: 'CODEX_MANAGED_THREAD_NAME_FAILED'
    });
    assert.equal(harness.subscriptions.size, 0);
  });

  await t.test('archive protection setup failure', async () => {
    const harness = createLifecycleHarness({
      client: {
        subscribeNotifications: () => { throw new Error('subscription rejected'); }
      }
    });
    await assert.rejects(
      harness.lifecycle.startInvocation({
        attemptIdentity: { claimId: 'claim-protection' },
        activeName: ACTIVE_NAME,
        input: [{ type: 'text', text: 'draw' }]
      }),
      ({ code }) => code === 'CODEX_MANAGED_THREAD_PROTECTION_FAILED'
    );
    assert.deepEqual(harness.calls.map((call) => call[0]), [
      'thread/start', 'ledger/thread', 'ledger/preparation_failed', 'thread/archive'
    ]);
  });

  await t.test('protection cleanup failure transfers exact recovery ownership', async () => {
    const harness = createLifecycleHarness({
      client: {
        setThreadName: async () => { throw new Error('name rejected'); },
        subscribeNotifications: () => () => { throw new Error('unsubscribe rejected'); }
      }
    });
    let caught;
    try {
      await harness.lifecycle.startInvocation({
        attemptIdentity: { claimId: 'claim-protection-cleanup' },
        activeName: ACTIVE_NAME,
        input: [{ type: 'text', text: 'draw' }]
      });
    } catch (error) {
      caught = error;
    }
    assert.equal(caught.code, 'CODEX_MANAGED_THREAD_NAME_FAILED');
    assert.equal(caught.protectedRecovery, true);
    assert.equal(caught.threadId, 'thread-1');
    assert.equal(typeof caught.disposeManagedThreadProtection, 'function');
    assert.equal(caught.cleanupOwnership.threadProtectionCleanupIncomplete, true);
    assert.equal(harness.calls.some(([kind]) => kind === 'thread/archive'), false);
  });

  await t.test('pin failure', async () => {
    const harness = createLifecycleHarness({
      pinAdapter: {
        supported: true,
        setPinned: async (threadId, pinned) => {
          harness.calls.push(['pin', threadId, pinned]);
          if (pinned) throw new Error('pin rejected');
        }
      }
    });
    const result = await harness.lifecycle.startInvocation({
      attemptIdentity: { claimId: 'claim-pin' },
      activeName: ACTIVE_NAME,
      input: [{ type: 'text', text: 'draw' }]
    });
    assert.deepEqual(harness.calls.map((call) => call[0]), [
      'thread/start', 'ledger/thread', 'thread/name/set', 'pin',
      'ledger/invocation_registered', 'beforeTurnStart', 'turn/start', 'ledger/turn_started'
    ]);
    assert.equal(result.turnId, 'turn-1');
    assert.equal(result.pinWarning.stage, 'pin_thread');
    assert.match(result.pinWarning.message, /pin rejected/u);
  });

  await t.test('failed empty-thread unpin is diagnosed but archive still runs', async () => {
    let pinAttempts = 0;
    let archiveCalls = 0;
    const harness = createLifecycleHarness({
      client: {
        archiveThread: async () => { archiveCalls += 1; }
      },
      attemptLedger: {
        recordInvocationRegistered: async () => { throw new Error('ledger unavailable'); }
      },
      pinAdapter: {
        supported: true,
        setPinned: async () => {
          pinAttempts += 1;
          throw new Error(pinAttempts === 1 ? 'pin outcome unknown' : 'unpin failed');
        }
      }
    });
    await assert.rejects(
      harness.lifecycle.startInvocation({
        attemptIdentity: { claimId: 'claim-pin-uncertain' },
        activeName: ACTIVE_NAME,
        input: [{ type: 'text', text: 'draw' }]
      }),
      (error) => error.code === 'CODEX_INVOCATION_REGISTRATION_FAILED'
        && error.details.cleanupErrors.some(({ stage }) => stage === 'unpin_empty_thread')
    );
    assert.equal(pinAttempts, 2);
    assert.equal(archiveCalls, 1);
  });
});

test('invocation registration failure is recorded authoritatively before empty-thread cleanup', async () => {
  const harness = createLifecycleHarness({
    attemptLedger: {
      recordInvocationRegistered: async (record) => {
        harness.calls.push(['ledger/invocation_registered', record]);
        throw new Error('ledger unavailable');
      }
    }
  });
  await assert.rejects(
    harness.lifecycle.startInvocation({
      attemptIdentity: { claimId: 'claim-register' },
      activeName: ACTIVE_NAME,
      input: [{ type: 'text', text: 'draw' }]
    }),
    ({ code }) => code === 'CODEX_INVOCATION_REGISTRATION_FAILED'
  );
  assert.deepEqual(harness.calls.map((call) => call[0]), [
    'thread/start', 'ledger/thread', 'thread/name/set', 'pin',
    'ledger/invocation_registered', 'ledger/preparation_failed', 'pin', 'thread/archive'
  ]);
  assert.deepEqual(harness.calls[5][1], {
    threadId: 'thread-1',
    failureStage: 'record_invocation_registered',
    failureCode: 'CODEX_INVOCATION_REGISTRATION_FAILED'
  });
  assert.equal(harness.calls.some(([method]) => method === 'turn/start'), false);
});

test('required beforeTurnStart setup completes before turn/start and hook failure starts no turn', async () => {
  const harness = createLifecycleHarness({
    beforeTurnStart: async ({ threadId, attemptIdentity }) => {
      harness.calls.push(['beforeTurnStart', { threadId, attemptIdentity }]);
      throw new Error('subscription setup failed');
    }
  });
  await assert.rejects(
    harness.lifecycle.startInvocation({
      attemptIdentity: { claimId: 'claim-subscription-failure' },
      activeName: ACTIVE_NAME,
      input: [{ type: 'text', text: 'draw' }]
    }),
    ({ code }) => code === 'CODEX_BEFORE_TURN_START_FAILED'
  );
  assert.deepEqual(harness.calls.map((call) => call[0]), [
    'thread/start', 'ledger/thread', 'thread/name/set', 'pin',
    'ledger/invocation_registered', 'beforeTurnStart', 'ledger/preparation_failed',
    'pin', 'thread/archive'
  ]);
  assert.deepEqual(harness.calls[6][1], {
    threadId: 'thread-1',
    failureStage: 'before_turn_start',
    failureCode: 'CODEX_BEFORE_TURN_START_FAILED'
  });
  assert.equal(harness.calls.some(([method]) => method === 'turn/start'), false);
});

test('turn/start failure preserves observer and managed-thread cleanup ownership for reconciliation', async () => {
  const earlyEvents = [];
  let observerActive = false;
  let disposed = 0;
  const turnError = Object.assign(new Error('response lost'), {
    code: 'APP_SERVER_REQUEST_TIMEOUT',
    method: 'turn/start',
    requestId: 41,
    runtimeGeneration: 'a'.repeat(32),
    connectionEpoch: 9,
    outcomeUnknown: true
  });
  const harness = createLifecycleHarness({
    beforeTurnStart: async ({ threadId }) => {
      harness.calls.push(['beforeTurnStart', threadId]);
      observerActive = true;
      return async () => {
        disposed += 1;
        observerActive = false;
      };
    },
    client: {
      startTurn: async (params) => {
        harness.calls.push(['turn/start', params]);
        assert.equal(observerActive, true);
        earlyEvents.push({ threadId: params.threadId, event: 'turn/started' });
        throw turnError;
      }
    }
  });
  let caught;
  try {
    await harness.lifecycle.startInvocation({
      attemptIdentity: { projectId: 'project-a', claimId: 'claim-turn-unknown' },
      activeName: ACTIVE_NAME,
      input: [{ type: 'text', text: 'draw' }]
    });
  } catch (error) {
    caught = error;
  }
  assert.equal(caught.code, 'CODEX_MANAGED_TURN_START_FAILED');
  assert.equal(caught.cause, turnError);
  assert.equal(caught.threadId, 'thread-1');
  assert.equal(caught.outcomeUnknown, true);
  assert.equal(caught.requestId, 41);
  assert.equal(caught.cleanupOwnership.observerDisposerOwnedByCaller, true);
  assert.equal(caught.cleanupOwnership.threadProtectionActive, true);
  assert.equal(caught.cleanupOwnership.threadProtectionDisposerOwnedByCaller, true);
  assert.equal(typeof caught.disposeManagedThreadProtection, 'function');
  assert.notEqual(caught.disposeManagedThreadProtection, caught.disposeTurnObservers);
  assert.deepEqual(caught.attemptIdentity, {
    projectId: 'project-a', claimId: 'claim-turn-unknown'
  });
  assert.deepEqual(earlyEvents, [{ threadId: 'thread-1', event: 'turn/started' }]);
  const uncertainRecord = harness.calls.find(([method]) => method === 'ledger/turn_start_uncertain');
  assert.deepEqual(uncertainRecord[1], {
    attemptIdentity: { projectId: 'project-a', claimId: 'claim-turn-unknown' },
    threadId: 'thread-1',
    lifecycleState: 'turn_start_uncertain',
    failureCode: 'APP_SERVER_REQUEST_TIMEOUT',
    requestId: 41,
    runtimeGeneration: 'a'.repeat(32),
    connectionEpoch: 9
  });
  assert.equal(caught.protectionPersisted, true);
  assert.equal(observerActive, true);
  assert.equal(harness.calls.some(([method]) => method === 'thread/archive'), false);
  assert.equal(await caught.disposeTurnObservers(), true);
  assert.equal(await caught.disposeTurnObservers(), false);
  assert.equal(observerActive, false);
  assert.equal(disposed, 1);
  assert.equal(harness.subscriptions.size, 1);
  assert.equal(await caught.disposeManagedThreadProtection(), true);
  assert.equal(await caught.disposeManagedThreadProtection(), false);
  assert.equal(harness.subscriptions.size, 0);
});

test('proven turn/start rejection records failure then unpins and archives the empty thread', async () => {
  const rejection = Object.assign(new Error('turn rejected'), {
    code: 'APP_SERVER_RPC_ERROR',
    method: 'turn/start',
    requestId: 52,
    outcomeUnknown: false
  });
  const harness = createLifecycleHarness({
    client: {
      startTurn: async (params) => {
        harness.calls.push(['turn/start', params]);
        throw rejection;
      }
    }
  });
  await assert.rejects(
    harness.lifecycle.startInvocation({
      attemptIdentity: { claimId: 'claim-proven-rejection' },
      activeName: ACTIVE_NAME,
      input: [{ type: 'text', text: 'draw' }]
    }),
    (error) => {
      assert.equal(error.code, 'CODEX_MANAGED_TURN_START_REJECTED');
      assert.equal(error.outcomeUnknown, false);
      assert.equal(error.protectionPersisted, true);
      assert.deepEqual(error.cleanupErrors, []);
      return true;
    }
  );
  assert.deepEqual(harness.calls.slice(-4).map((call) => call[0]), [
    'ledger/turn_start_failure', 'pin', 'thread/archive',
    'disposeTurnObservers'
  ]);
  assert.equal(harness.subscriptions.size, 0);
});

test('invalid turn response is protected as uncertain and never archived', async () => {
  const harness = createLifecycleHarness({
    client: {
      startTurn: async (params) => {
        harness.calls.push(['turn/start', params]);
        return { turn: {} };
      }
    }
  });
  let caught;
  try {
    await harness.lifecycle.startInvocation({
      attemptIdentity: { claimId: 'claim-invalid-turn-response' },
      activeName: ACTIVE_NAME,
      input: [{ type: 'text', text: 'draw' }]
    });
  } catch (error) {
    caught = error;
  }
  assert.equal(caught.code, 'CODEX_MANAGED_TURN_START_FAILED');
  assert.equal(caught.outcomeUnknown, true);
  assert.equal(caught.protectionPersisted, true);
  const protectedRecord = harness.calls.find(
    ([method]) => method === 'ledger/turn_start_uncertain'
  );
  assert.equal(protectedRecord[1].failureCode, 'CODEX_TURN_START_RESPONSE_INVALID');
  assert.equal(harness.calls.some(([method]) => method === 'thread/archive'), false);
  assert.equal(await caught.disposeTurnObservers(), true);
});

test('turnId ledger failure preserves the known active turn and observer for recovery', async () => {
  const harness = createLifecycleHarness({
    attemptLedger: {
      recordTurnStarted: async (record) => {
        harness.calls.push(['ledger/turn_started', record]);
        throw new Error('turn ledger unavailable');
      }
    }
  });
  let caught;
  try {
    await harness.lifecycle.startInvocation({
      attemptIdentity: { claimId: 'claim-turn-ledger-failure' },
      activeName: ACTIVE_NAME,
      input: [{ type: 'text', text: 'draw' }]
    });
  } catch (error) {
    caught = error;
  }
  assert.equal(caught.code, 'CODEX_TURN_START_LEDGER_FAILED');
  assert.equal(caught.threadId, 'thread-1');
  assert.equal(caught.turnId, 'turn-1');
  assert.equal(caught.protectionPersisted, true);
  assert.equal(harness.calls.some(([method]) => method === 'thread/archive'), false);
  const protectedRecord = harness.calls.find(
    ([method, record]) => method === 'ledger/turn_start_uncertain'
      && record.lifecycleState === 'turn_id_persist_failed'
  );
  assert.equal(protectedRecord[1].turnId, 'turn-1');
  assert.equal(await caught.disposeTurnObservers(), true);
});

test('current runtime without pin support still names, registers, and starts the managed turn', async () => {
  let pinCalls = 0;
  const harness = createLifecycleHarness({
    pinAdapter: {
      supported: false,
      async setPinned() { pinCalls += 1; throw new Error('must not call unsupported pin RPC'); }
    }
  });
  const result = await harness.lifecycle.startInvocation({
    attemptIdentity: { claimId: 'claim-1' },
    activeName: ACTIVE_NAME,
    input: [{ type: 'text', text: 'draw' }]
  });
  assert.equal(result.turnId, 'turn-1');
  assert.equal(result.pinWarning, null);
  assert.equal(pinCalls, 0);
  assert.deepEqual(harness.calls.map(([kind]) => kind), [
    'thread/start', 'ledger/thread', 'thread/name/set',
    'ledger/invocation_registered', 'beforeTurnStart', 'turn/start', 'ledger/turn_started'
  ]);

  const finalized = await harness.lifecycle.finalizeInvocation({
    threadId: result.threadId,
    terminalName: '【已完成】项目A [f99d]｜普通出图｜PRP-006',
    businessCommitted: true,
    capacityReleased: true
  });
  assert.equal(finalized.cleanupComplete, true);
  assert.equal(pinCalls, 0);
  assert.deepEqual(harness.calls.slice(-3).map(([kind]) => kind), [
    'thread/name/set', 'thread/archive', 'ledger/archived'
  ]);
});

test('terminal cleanup requires business and capacity proof, then unpins, renames, and archives', async () => {
  const harness = createLifecycleHarness();
  await assert.rejects(
    harness.lifecycle.finalizeInvocation({
      threadId: 'thread-1',
      terminalName: '【已完成】项目A [f99d]｜普通出图｜PRP-006',
      businessCommitted: true,
      capacityReleased: false
    }),
    ({ code }) => code === 'CODEX_THREAD_TERMINAL_PROOF_REQUIRED'
  );
  assert.deepEqual(harness.calls, []);

  const result = await harness.lifecycle.finalizeInvocation({
    threadId: 'thread-1',
    terminalName: '【已完成】项目A [f99d]｜普通出图｜PRP-006',
    businessCommitted: true,
    capacityReleased: true
  });
  assert.equal(result.cleanupComplete, true);
  assert.deepEqual(harness.calls.map((call) => call[0]), [
    'pin', 'thread/name/set', 'thread/archive', 'ledger/archived'
  ]);
  assert.deepEqual(harness.calls[0], ['pin', 'thread-1', false]);
});

test('terminal cleanup records mutations failures without letting unpin block safe archival', async (t) => {
  await t.test('unpin failure continues through rename and archive', async () => {
    let imageGenCalls = 0;
    let renameCalls = 0;
    let archiveCalls = 0;
    const harness = createLifecycleHarness({
      client: {
        setThreadName: async () => { renameCalls += 1; },
        archiveThread: async () => { archiveCalls += 1; },
        generateImage: async () => { imageGenCalls += 1; }
      },
      pinAdapter: {
        supported: true,
        setPinned: async () => { throw new Error('unpin failed'); }
      }
    });
    const result = await harness.lifecycle.finalizeInvocation({
      threadId: 'thread-1',
      terminalName: '【已隔离】项目A [f99d]｜普通出图｜PRP-006',
      businessCommitted: true,
      capacityReleased: true
    });
    assert.equal(result.businessCommitted, true);
    assert.equal(result.cleanupComplete, true);
    assert.deepEqual(result.cleanupErrors, []);
    assert.deepEqual(result.pinWarnings.map(({ stage }) => stage), ['unpin']);
    assert.equal(renameCalls, 1);
    assert.equal(archiveCalls, 1);
    assert.equal(imageGenCalls, 0);
    assert.deepEqual(harness.calls.map(([kind]) => kind), ['ledger/archived']);
  });

  await t.test('rename failure stops archive', async () => {
    let archiveCalls = 0;
    const harness = createLifecycleHarness({
      client: {
        setThreadName: async () => { throw new Error('rename failed'); },
        archiveThread: async () => { archiveCalls += 1; }
      }
    });
    const result = await harness.lifecycle.finalizeInvocation({
      threadId: 'thread-1',
      terminalName: '【已完成】项目A [f99d]｜普通出图｜PRP-006',
      businessCommitted: true,
      capacityReleased: true
    });
    assert.equal(result.cleanupComplete, false);
    assert.deepEqual(result.cleanupErrors.map(({ stage }) => stage), ['terminal_rename']);
    assert.equal(archiveCalls, 0);
    assert.deepEqual(harness.calls.map((call) => call[0]), [
      'pin', 'ledger/cleanup_failed'
    ]);
  });

  await t.test('archive failure occurs only after successful unpin and rename', async () => {
    const harness = createLifecycleHarness({
      client: {
        archiveThread: async (threadId) => {
          harness.calls.push(['thread/archive', threadId]);
          throw new Error('archive failed');
        }
      }
    });
    const result = await harness.lifecycle.finalizeInvocation({
      threadId: 'thread-1',
      terminalName: '【已完成】项目A [f99d]｜普通出图｜PRP-006',
      businessCommitted: true,
      capacityReleased: true
    });
    assert.equal(result.cleanupComplete, false);
    assert.deepEqual(result.cleanupErrors.map(({ stage }) => stage), ['archive']);
    assert.deepEqual(harness.calls.map((call) => call[0]), [
      'pin', 'thread/name/set', 'thread/archive', 'ledger/cleanup_failed'
    ]);
  });
});

test('thread/start uncertain outcome is reconciled exactly once and never blindly retried', async (t) => {
  const candidate = (id, overrides = {}) => ({
    id,
    cwd: MANAGED_CWD,
    source: 'appServer',
    createdAt: 1_000,
    ...overrides
  });
  const uncertain = Object.assign(new Error('connection lost'), {
    code: 'APP_SERVER_PROCESS_EXITED',
    method: 'thread/start',
    outcomeUnknown: true
  });
  for (const [candidateCount, expectedCode] of [
    [0, 'CODEX_THREAD_START_RECONCILIATION_NOT_FOUND'],
    [2, 'CODEX_THREAD_START_RECONCILIATION_AMBIGUOUS']
  ]) {
    await t.test(`${candidateCount} candidates`, async () => {
      let starts = 0;
      let listCalls = 0;
      const harness = createLifecycleHarness({
        client: {
          startThread: async () => { starts += 1; throw uncertain; },
          listThreads: async ({ archived }) => {
            const baseline = listCalls < 2;
            listCalls += 1;
            return {
              data: baseline || archived
                ? []
                : Array.from({ length: candidateCount }, (_, index) => candidate(`thread-${index}`)),
              nextCursor: null
            };
          }
        },
        now: (() => {
          const values = [1_000_000, 1_000_500];
          return () => values.shift();
        })()
      });
      await assert.rejects(
        harness.lifecycle.startInvocation({
          attemptIdentity: { claimId: `claim-${candidateCount}` },
          activeName: ACTIVE_NAME,
          input: [{ type: 'text', text: 'draw' }]
        }),
        ({ code }) => code === expectedCode
      );
      assert.equal(starts, 1);
      assert.equal(harness.calls.some(([method]) => method === 'turn/start'), false);
    });
  }

  await t.test('one candidate', async () => {
    let starts = 0;
    let listCalls = 0;
    const harness = createLifecycleHarness({
      client: {
        startThread: async () => { starts += 1; throw uncertain; },
        listThreads: async ({ archived }) => {
          const baseline = listCalls < 2;
          listCalls += 1;
          return {
            data: baseline || archived ? [] : [candidate('thread-reconciled')],
            nextCursor: null
          };
        }
      },
      now: (() => {
        const values = [1_000_000, 1_000_500];
        return () => values.shift();
      })()
    });
    const result = await harness.lifecycle.startInvocation({
      attemptIdentity: { claimId: 'claim-one' },
      activeName: ACTIVE_NAME,
      input: [{ type: 'text', text: 'draw' }]
    });
    assert.equal(starts, 1);
    assert.equal(result.threadId, 'thread-reconciled');
    assert.equal(result.reconciled, true);
    assert.deepEqual(harness.calls.slice(0, 3).map((call) => call[0]), [
      'ledger/is_thread_bound', 'ledger/thread_reconciliation', 'ledger/thread'
    ]);
    assert.equal(harness.calls[1][1].threadId, 'thread-reconciled');
    assert.deepEqual(harness.calls[1][1].baselineThreadIds, []);
    assert.equal(harness.calls[2][1].reconciled, true);
  });

  for (const [label, candidateOverrides, bound] of [
    ['wrong cwd', { cwd: 'D:\\other' }, false],
    ['wrong source', { source: 'cli' }, false],
    ['outside creation window', { createdAt: 999 }, false],
    ['already bound', {}, true]
  ]) {
    await t.test(`sole arbitrary candidate is rejected: ${label}`, async () => {
      let listCalls = 0;
      const harness = createLifecycleHarness({
        client: {
          startThread: async () => { throw uncertain; },
          listThreads: async ({ archived }) => {
            const baseline = listCalls < 2;
            listCalls += 1;
            return {
              data: baseline || archived
                ? []
                : [candidate('thread-unproven', candidateOverrides)],
              nextCursor: null
            };
          }
        },
        attemptLedger: {
          isThreadBound: async () => bound
        },
        now: (() => {
          const values = [1_000_000, 1_000_500];
          return () => values.shift();
        })()
      });
      await assert.rejects(
        harness.lifecycle.startInvocation({
          attemptIdentity: { claimId: `claim-${label}` },
          activeName: ACTIVE_NAME,
          input: [{ type: 'text', text: 'draw' }]
        }),
        ({ code }) => code === 'CODEX_THREAD_START_RECONCILIATION_NOT_FOUND'
      );
      assert.equal(harness.calls.some(([method]) => method === 'turn/start'), false);
    });
  }

  await t.test('invalid thread/start response uses the same fenced reconciliation', async () => {
    let listCalls = 0;
    const harness = createLifecycleHarness({
      client: {
        startThread: async () => ({ thread: {} }),
        listThreads: async ({ archived }) => {
          const baseline = listCalls < 2;
          listCalls += 1;
          return {
            data: baseline || archived ? [] : [candidate('thread-after-invalid-response')],
            nextCursor: null
          };
        }
      },
      now: (() => {
        const values = [1_000_000, 1_000_500];
        return () => values.shift();
      })()
    });
    const result = await harness.lifecycle.startInvocation({
      attemptIdentity: { claimId: 'claim-invalid-response' },
      activeName: ACTIVE_NAME,
      input: [{ type: 'text', text: 'draw' }]
    });
    assert.equal(result.threadId, 'thread-after-invalid-response');
    assert.equal(result.reconciled, true);
    assert.equal(harness.calls[1][1].triggerCode, 'CODEX_THREAD_START_RESPONSE_INVALID');
  });

  await t.test('a thread present in the pre-start baseline is never accepted as the result', async () => {
    let listCalls = 0;
    const existing = candidate('thread-existing');
    const harness = createLifecycleHarness({
      client: {
        startThread: async () => { throw uncertain; },
        listThreads: async ({ archived }) => {
          listCalls += 1;
          return { data: archived ? [] : [existing], nextCursor: null };
        }
      },
      now: (() => {
        const values = [1_000_000, 1_000_500];
        return () => values.shift();
      })()
    });
    await assert.rejects(
      harness.lifecycle.startInvocation({
        attemptIdentity: { claimId: 'claim-existing-baseline' },
        activeName: ACTIVE_NAME,
        input: [{ type: 'text', text: 'draw' }]
      }),
      ({ code }) => code === 'CODEX_THREAD_START_RECONCILIATION_NOT_FOUND'
    );
    assert.equal(listCalls, 4);
    assert.equal(harness.calls.some(([method]) => method === 'ledger/is_thread_bound'), false);
  });
});

test('pre-start baseline and thread/start are single-flight across concurrent invocations', async () => {
  let listCalls = 0;
  let startCalls = 0;
  let releaseFirst;
  let markFirstStarted;
  const firstStarted = new Promise((resolve) => { markFirstStarted = resolve; });
  const firstRelease = new Promise((resolve) => { releaseFirst = resolve; });
  const harness = createLifecycleHarness({
    client: {
      listThreads: async () => {
        listCalls += 1;
        return { data: [], nextCursor: null };
      },
      startThread: async () => {
        startCalls += 1;
        const current = startCalls;
        if (current === 1) {
          markFirstStarted();
          await firstRelease;
        }
        return { thread: { id: `thread-${current}` } };
      }
    }
  });
  const first = harness.lifecycle.startInvocation({
    attemptIdentity: { claimId: 'claim-concurrent-1' },
    activeName: ACTIVE_NAME,
    input: [{ type: 'text', text: 'draw one' }]
  });
  await firstStarted;
  const second = harness.lifecycle.startInvocation({
    attemptIdentity: { claimId: 'claim-concurrent-2' },
    activeName: ACTIVE_NAME,
    input: [{ type: 'text', text: 'draw two' }]
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(startCalls, 1);
  assert.equal(listCalls, 2);
  releaseFirst();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.equal(startCalls, 2);
  assert.equal(listCalls, 4);
  assert.deepEqual([firstResult.threadId, secondResult.threadId], ['thread-1', 'thread-2']);
  await Promise.all([
    firstResult.disposeTurnObservers(),
    secondResult.disposeTurnObservers()
  ]);
});

test('thread creation remains single-flight through authoritative compare-and-bind', async (t) => {
  await t.test('a delayed successful bind prevents a second start from entering early', async () => {
    let listCalls = 0;
    let startCalls = 0;
    let bindCalls = 0;
    let releaseFirstBind;
    let markFirstBindStarted;
    const firstBindStarted = new Promise((resolve) => { markFirstBindStarted = resolve; });
    const firstBindRelease = new Promise((resolve) => { releaseFirstBind = resolve; });
    const harness = createLifecycleHarness({
      client: {
        listThreads: async () => {
          listCalls += 1;
          return { data: [], nextCursor: null };
        },
        startThread: async () => {
          startCalls += 1;
          return { thread: { id: `thread-bind-${startCalls}` } };
        }
      },
      attemptLedger: {
        recordThreadId: async (record) => {
          bindCalls += 1;
          harness.calls.push(['ledger/thread', record]);
          if (bindCalls === 1) {
            markFirstBindStarted();
            await firstBindRelease;
          }
        }
      }
    });
    const first = harness.lifecycle.startInvocation({
      attemptIdentity: { claimId: 'claim-bind-delayed-a' },
      activeName: ACTIVE_NAME,
      input: [{ type: 'text', text: 'draw one' }]
    });
    await firstBindStarted;
    const peerLifecycle = createManagedCodexThreadLifecycle({
      client: { ...harness.client },
      managedCwd: MANAGED_CWD,
      attemptLedger: harness.attemptLedger,
      threadStartCoordinator: harness.threadStartCoordinator,
      pinAdapter: harness.pinAdapter,
      beforeTurnStart: async () => async () => {}
    });
    const second = peerLifecycle.startInvocation({
      attemptIdentity: { claimId: 'claim-bind-delayed-b' },
      activeName: ACTIVE_NAME,
      input: [{ type: 'text', text: 'draw two' }]
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(startCalls, 1);
    assert.equal(listCalls, 2);
    assert.equal(bindCalls, 1);

    releaseFirstBind();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.deepEqual(
      [firstResult.threadId, secondResult.threadId],
      ['thread-bind-1', 'thread-bind-2']
    );
    assert.equal(startCalls, 2);
    assert.equal(listCalls, 4);
    assert.equal(bindCalls, 2);
    await Promise.all([
      firstResult.disposeTurnObservers(),
      secondResult.disposeTurnObservers()
    ]);
  });

  for (const bindFailure of ['throw', 'false']) {
    await t.test(`a ${bindFailure} bind failure retains the thread and poisons later starts`, async () => {
      let listCalls = 0;
      let startCalls = 0;
      let bindCalls = 0;
      let releaseBind;
      let markBindStarted;
      const bindStarted = new Promise((resolve) => { markBindStarted = resolve; });
      const bindRelease = new Promise((resolve) => { releaseBind = resolve; });
      const harness = createLifecycleHarness({
        client: {
          listThreads: async () => {
            listCalls += 1;
            return { data: [], nextCursor: null };
          },
          startThread: async () => {
            startCalls += 1;
            return { thread: { id: 'thread-bind-unowned' } };
          }
        },
        attemptLedger: {
          recordThreadId: async () => {
            bindCalls += 1;
            markBindStarted();
            await bindRelease;
            if (bindFailure === 'throw') throw new Error('compare-and-bind unavailable');
            return false;
          }
        }
      });
      const first = harness.lifecycle.startInvocation({
        attemptIdentity: { claimId: `claim-bind-${bindFailure}-a` },
        activeName: ACTIVE_NAME,
        input: [{ type: 'text', text: 'draw one' }]
      });
      await bindStarted;
      const peerLifecycle = createManagedCodexThreadLifecycle({
        client: { ...harness.client },
        managedCwd: MANAGED_CWD,
        attemptLedger: harness.attemptLedger,
        threadStartCoordinator: harness.threadStartCoordinator,
        pinAdapter: harness.pinAdapter,
        beforeTurnStart: async () => async () => {}
      });
      const second = peerLifecycle.startInvocation({
        attemptIdentity: { claimId: `claim-bind-${bindFailure}-b` },
        activeName: ACTIVE_NAME,
        input: [{ type: 'text', text: 'draw two' }]
      });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(startCalls, 1);
      assert.equal(listCalls, 2);
      assert.equal(bindCalls, 1);

      releaseBind();
      const [firstResult, secondResult] = await Promise.allSettled([first, second]);
      assert.equal(firstResult.status, 'rejected');
      assert.equal(firstResult.reason.code, 'CODEX_MANAGED_THREAD_LEDGER_FAILED');
      assert.equal(firstResult.reason.state, 'environment_blocked');
      assert.equal(firstResult.reason.scope, 'global');
      assert.equal(firstResult.reason.details.retainedForRecovery, true);
      assert.equal(secondResult.status, 'rejected');
      assert.equal(secondResult.reason.code, 'CODEX_MANAGED_THREAD_LIFECYCLE_POISONED');
      assert.equal(secondResult.reason.state, 'environment_blocked');
      assert.equal(startCalls, 1);
      assert.equal(listCalls, 2);
      assert.equal(bindCalls, 1);
      assert.equal(
        harness.calls.some(([method]) => method === 'ledger/thread_reconciliation'),
        false
      );
      assert.equal(harness.calls.some(([method]) => method === 'thread/archive'), false);
      assert.equal(harness.calls.some(([method]) => method === 'thread/name/set'), false);
      assert.equal(harness.calls.some(([method]) => method === 'pin'), false);
      assert.equal(harness.calls.some(([method]) => method === 'turn/start'), false);
    });
  }
});

test('lifecycle turnOptions reject every field outside the required 0.150 subset before listing', async () => {
  let listCalls = 0;
  const harness = createLifecycleHarness({
    client: {
      listThreads: async () => {
        listCalls += 1;
        return { data: [], nextCursor: null };
      }
    }
  });
  await assert.rejects(
    harness.lifecycle.startInvocation({
      attemptIdentity: { claimId: 'claim-unknown-turn-option' },
      activeName: ACTIVE_NAME,
      input: [{ type: 'text', text: 'draw' }],
      turnOptions: { summary: 'auto' }
    }),
    TypeError
  );
  assert.equal(listCalls, 0);
  await assert.rejects(
    harness.lifecycle.startInvocation({
      attemptIdentity: { claimId: 'claim-invalid-model-option' },
      activeName: ACTIVE_NAME,
      input: [{ type: 'text', text: 'draw' }],
      turnOptions: { model: 17 }
    }),
    TypeError
  );
  assert.equal(listCalls, 0);
});

test('managed thread listing exhausts active and archived appServer pages with exact filters', async () => {
  const calls = [];
  const pages = new Map([
    ['false:null', { data: [{ id: 'active-1' }], nextCursor: 'active-next' }],
    ['false:active-next', { data: [{ id: 'active-2' }], nextCursor: null }],
    ['true:null', { data: [{ id: 'archived-1' }], nextCursor: 'archived-next' }],
    ['true:archived-next', { data: [{ id: 'archived-2' }], nextCursor: null }]
  ]);
  const client = {
    listThreads: async (params) => {
      calls.push(params);
      return pages.get(`${params.archived}:${params.cursor ?? 'null'}`);
    }
  };
  const result = await listManagedCodexThreadsExhaustively({
    client, managedCwd: MANAGED_CWD, limit: 2
  });
  assert.deepEqual(result.active.map(({ id }) => id), ['active-1', 'active-2']);
  assert.deepEqual(result.archived.map(({ id }) => id), ['archived-1', 'archived-2']);
  assert.deepEqual(calls, [
    {
      limit: 2, sourceKinds: ['appServer'], archived: false,
      cwd: MANAGED_CWD, useStateDbOnly: false
    },
    {
      cursor: 'active-next', limit: 2, sourceKinds: ['appServer'], archived: false,
      cwd: MANAGED_CWD, useStateDbOnly: false
    },
    {
      limit: 2, sourceKinds: ['appServer'], archived: true,
      cwd: MANAGED_CWD, useStateDbOnly: false
    },
    {
      cursor: 'archived-next', limit: 2, sourceKinds: ['appServer'], archived: true,
      cwd: MANAGED_CWD, useStateDbOnly: false
    }
  ]);
});

test('thread list failures, cursor cycles, and page caps fail closed instead of proving absence', async (t) => {
  await t.test('list failure', async () => {
    await assert.rejects(
      listManagedCodexThreadsExhaustively({
        client: { listThreads: async () => { throw new Error('offline'); } },
        managedCwd: MANAGED_CWD
      }),
      ({ code }) => code === 'CODEX_THREAD_LIST_FAILED'
    );
  });

  await t.test('cursor cycle', async () => {
    await assert.rejects(
      listManagedCodexThreadsExhaustively({
        client: { listThreads: async () => ({ data: [], nextCursor: 'same' }) },
        managedCwd: MANAGED_CWD
      }),
      ({ code }) => code === 'CODEX_THREAD_LIST_CURSOR_CYCLE'
    );
  });

  await t.test('page limit', async () => {
    let page = 0;
    await assert.rejects(
      listManagedCodexThreadsExhaustively({
        client: {
          listThreads: async () => ({ data: [], nextCursor: `cursor-${page += 1}` })
        },
        managedCwd: MANAGED_CWD,
        maxPages: 2
      }),
      ({ code }) => code === 'CODEX_THREAD_LIST_PAGE_LIMIT_EXCEEDED'
    );
  });

  await t.test('callers cannot raise the public hard page limit', async () => {
    let calls = 0;
    await assert.rejects(
      listManagedCodexThreadsExhaustively({
        client: {
          listThreads: async () => {
            calls += 1;
            return { data: [], nextCursor: null };
          }
        },
        managedCwd: MANAGED_CWD,
        maxPages: 1_001
      }),
      TypeError
    );
    assert.equal(calls, 0);
  });

  await t.test('a response page cannot exceed its requested limit', async () => {
    let calls = 0;
    await assert.rejects(
      listManagedCodexThreadsExhaustively({
        client: {
          listThreads: async () => {
            calls += 1;
            return { data: [{ id: 'thread-a' }, { id: 'thread-b' }], nextCursor: null };
          }
        },
        managedCwd: MANAGED_CWD,
        limit: 1
      }),
      ({ code }) => code === 'CODEX_THREAD_LIST_RESPONSE_INVALID'
    );
    assert.equal(calls, 1);
  });

  await t.test('one thread cannot appear in both active and archived snapshots', async () => {
    await assert.rejects(
      listManagedCodexThreadsExhaustively({
        client: {
          listThreads: async ({ archived }) => ({
            data: [{ id: archived ? 'thread-conflict' : 'thread-conflict' }],
            nextCursor: null
          })
        },
        managedCwd: MANAGED_CWD
      }),
      ({ code, details }) => code === 'CODEX_THREAD_LIST_STATE_CONFLICT'
        && details.threadId === 'thread-conflict'
    );
  });
});
