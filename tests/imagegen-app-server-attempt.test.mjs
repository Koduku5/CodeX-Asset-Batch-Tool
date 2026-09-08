import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  ImagegenAppServerAttemptError,
  readTrustedImagegenTerminalOutcome,
  runImagegenAppServerAttempt
} from '../src/server/imagegen-app-server-attempt.mjs';
import {
  createManagedCodexThreadStartCoordinator
} from '../src/server/managed-codex-thread-lifecycle.mjs';
import {
  createImagegenInvocationReceiptStore
} from '../src/server/imagegen-invocation-receipt-store.mjs';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const PNG_SHA256 = createHash('sha256').update(PNG).digest('hex');
const RESULT_PAYLOAD = `data:image/png;base64,${PNG.toString('base64')}`;
const MANAGED_CWD = path.resolve('.node-test-tmp', 'managed-imagegen-attempt');
const ACTIVE_NAME = '【请勿操作】项目A｜普通出图｜运行中';
const TERMINAL_NAME = '已完成｜项目A｜普通出图';
const CLAIM_IDENTITY = Object.freeze({
  projectId: 'project-a',
  projectRootIdentity: '7:42:123456789',
  lane: 'generation',
  executionId: 'execution-a',
  slot: 2,
  claimId: 'claim-a',
  nonce: 'nonce-a-12345678',
  fenceEpoch: 3,
  runtimeGeneration: 'a'.repeat(32)
});
const TURN_INPUT = Object.freeze([Object.freeze({
  type: 'text',
  text: [
    '这是冻结的后台调用，只调用一次 ImageGen，不要调用第二次。',
    'FROZEN_EXACT_PROMPT_JSON="一只白猫"',
    'const result = await tools.image_gen__imagegen({prompt:"一只白猫"}); generatedImage(result);'
  ].join('\n')
})]);
const USAGE_LIMIT_FAILURE = Object.freeze({
  type: 'usageLimitExceeded',
  limitId: 'image_generation',
  resetsAt: 1_800_000_000
});

const imageItem = ({
  itemId = 'item-a',
  savedPath,
  status = 'completed',
  result = RESULT_PAYLOAD,
  revisedPrompt = null,
  failure = null
} = {}) => ({
  type: 'imageGeneration',
  id: itemId,
  status,
  result,
  revisedPrompt,
  savedPath,
  failure,
  transparentBackground: false
});

const startedNotification = ({
  threadId = 'thread-a',
  turnId = 'turn-a',
  itemId = 'item-a'
} = {}) => ({
  method: 'item/started',
  params: {
    threadId,
    turnId,
    startedAtMs: 1000,
    item: imageItem({
      itemId,
      savedPath: null,
      status: 'inProgress',
      result: '',
      revisedPrompt: null
    })
  }
});

const completedNotification = ({
  threadId = 'thread-a',
  turnId = 'turn-a',
  itemId = 'item-a',
  savedPath,
  status = 'completed',
  result = RESULT_PAYLOAD,
  failure = null
} = {}) => ({
  method: 'item/completed',
  params: {
    threadId,
    turnId,
    completedAtMs: 2000,
    item: imageItem({ itemId, savedPath, status, result, failure })
  }
});

const rawNotification = ({
  threadId = 'thread-a',
  turnId = 'turn-a',
  itemId = 'item-a'
} = {}) => ({
  method: 'rawResponseItem/completed',
  params: {
    threadId,
    turnId,
    item: {
      type: 'image_generation_call',
      id: itemId,
      status: 'completed',
      result: RESULT_PAYLOAD,
      revised_prompt: null
    }
  }
});

const turnCompletedNotification = ({
  threadId = 'thread-a',
  turnId = 'turn-a',
  itemId = 'item-a',
  savedPath,
  status = 'completed',
  itemStatus = 'completed',
  result = RESULT_PAYLOAD,
  failure = null
} = {}) => ({
  method: 'turn/completed',
  params: {
    threadId,
    turn: {
      id: turnId,
      status,
      itemsView: 'full',
      items: [imageItem({
        itemId,
        savedPath,
        status: itemStatus,
        result,
        failure
      })]
    }
  }
});

const threadReadResponse = ({
  threadId = 'thread-a',
  turnId = 'turn-a',
  itemId = 'item-a',
  savedPath,
  status = 'completed',
  itemStatus = 'completed',
  result = RESULT_PAYLOAD,
  failure = null
} = {}) => ({
  thread: {
    id: threadId,
    turns: [{
      id: turnId,
      status,
      itemsView: 'full',
      items: [imageItem({
        itemId,
        savedPath,
        status: itemStatus,
        result,
        failure
      })]
    }]
  }
});

const createClientHarness = ({
  onStartTurn = async () => {},
  startTurnError = null,
  readThreadResponse = null,
  setThreadNameError = null,
  unsubscribeError = null,
  subscribeErrorAt = null
} = {}) => {
  const events = [];
  const subscriptions = new Set();
  let subscribeCalls = 0;
  const client = {
    async listThreads() { return { data: [], nextCursor: null }; },
    async startThread(params) {
      events.push(['thread/start', params]);
      return { thread: { id: 'thread-a' } };
    },
    async setThreadName(threadId, name) {
      events.push(['thread/name', threadId, name]);
      if (setThreadNameError) throw setThreadNameError;
    },
    async archiveThread(threadId) {
      events.push(['thread/archive', threadId]);
    },
    async unarchiveThread(threadId) {
      events.push(['thread/unarchive', threadId]);
    },
    subscribeNotifications(filter, listener) {
      subscribeCalls += 1;
      events.push(['subscribe', filter]);
      if (subscribeCalls === subscribeErrorAt) throw new Error('subscription rejected');
      const subscription = { filter, listener };
      subscriptions.add(subscription);
      let active = true;
      return () => {
        if (!active) return false;
        if (unsubscribeError) throw unsubscribeError;
        active = false;
        subscriptions.delete(subscription);
        events.push(['unsubscribe', filter.threadId]);
        return true;
      };
    },
    async startTurn(params) {
      events.push(['turn/start', params]);
      await onStartTurn({ emit, events });
      if (startTurnError) throw startTurnError;
      return { turn: { id: 'turn-a' } };
    },
    async readThread(threadId, options) {
      events.push(['thread/read', threadId, options]);
      if (typeof readThreadResponse === 'function') return readThreadResponse();
      if (readThreadResponse !== null) return structuredClone(readThreadResponse);
      throw Object.assign(new Error('thread/read should not be needed'), {
        method: 'thread/read'
      });
    }
  };
  async function emit(notification) {
    events.push(['emit', notification.method]);
    for (const { listener } of [...subscriptions]) await listener(notification);
  }
  return { client, events, emit, subscriptions };
};

const createPinHarness = (events) => ({
  supported: true,
  async setPinned(threadId, pinned) {
    events.push(['pin', threadId, pinned]);
  }
});

const createFakeReceipt = (events = []) => {
  const state = {
    ...CLAIM_IDENTITY,
    threadId: null,
    turnId: null,
    itemId: null,
    state: 'claimed',
    stableState: 'claimed',
    turnDispatchId: null,
    turnStartProtection: null,
    savedPath: null,
    pngSha256: null
  };
  return Object.freeze({
    async registerInvocation({ identity, threadId }) {
      assert.deepEqual(identity, CLAIM_IDENTITY);
      events.push(['receipt/register', threadId]);
      if (state.threadId !== null && state.threadId !== threadId) throw new Error('thread conflict');
      state.threadId = threadId;
      state.state = 'invocation_registered';
      state.stableState = 'invocation_registered';
      return structuredClone(state);
    },
    async authorizeTurnStart({ identity, threadId, dispatchId }) {
      assert.deepEqual(identity, CLAIM_IDENTITY);
      assert.equal(threadId, state.threadId);
      events.push(['receipt/authorize', dispatchId]);
      if (state.turnDispatchId !== null) throw new Error('turn gate already consumed');
      state.turnDispatchId = dispatchId;
      return structuredClone(state);
    },
    async protectUncertainTurnStart(input) {
      events.push(['receipt/protect', input.lifecycleState, input.dispatchId]);
      assert.equal(input.dispatchId, state.turnDispatchId);
      state.turnStartProtection = structuredClone(input);
      return structuredClone(state);
    },
    async bindTurn({ identity, threadId, turnId, dispatchId }) {
      assert.deepEqual(identity, CLAIM_IDENTITY);
      assert.equal(threadId, state.threadId);
      assert.equal(dispatchId, state.turnDispatchId);
      events.push(['receipt/bind-turn', threadId, turnId]);
      state.turnId = turnId;
      state.state = 'turn_started';
      state.stableState = 'turn_started';
      return structuredClone(state);
    },
    async bindImageStarted({ identity, threadId, turnId, itemId }) {
      assert.deepEqual(identity, CLAIM_IDENTITY);
      assert.equal(threadId, state.threadId);
      assert.equal(turnId, state.turnId);
      events.push(['receipt/bind-image', itemId]);
      state.itemId = itemId;
      state.state = 'image_started';
      state.stableState = 'image_started';
      return structuredClone(state);
    },
    async recordImageCompleted({ identity, evidence }) {
      assert.deepEqual(identity, CLAIM_IDENTITY);
      events.push(['receipt/record-image', evidence.itemId]);
      state.state = 'image_recorded';
      state.stableState = 'image_recorded';
      state.savedPath = evidence.savedPath;
      state.pngSha256 = PNG_SHA256;
      return structuredClone(state);
    },
    async readSnapshot() { return structuredClone(state); }
  });
};

const captureRejection = async (promise) => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail('expected promise to reject');
};

const baseOptions = ({ client, receiptStore, pinAdapter, events = [], overrides = {} }) => ({
  client,
  receiptStore,
  pinAdapter: pinAdapter ?? createPinHarness(events),
  managedCwd: MANAGED_CWD,
  managedCodexThreadStartCoordinator: createManagedCodexThreadStartCoordinator(),
  claimIdentity: CLAIM_IDENTITY,
  activeName: ACTIVE_NAME,
  input: TURN_INPUT,
  fallbackReadIntervalMs: 0,
  fallbackReadMaxAttempts: 1,
  fallbackReadDeadlineMs: 1_000,
  ...overrides
});

test('ImageGen distinguishes deterministic observer setup failure from protection cleanup recovery', async (t) => {
  await t.test('observer setup fails before turn and closes deterministically', async () => {
    const harness = createClientHarness({ subscribeErrorAt: 2 });
    const error = await captureRejection(runImagegenAppServerAttempt(baseOptions({
      client: harness.client,
      receiptStore: createFakeReceipt(),
      events: harness.events
    })));
    assert.equal(error.code, 'CODEX_BEFORE_TURN_START_FAILED');
    assert.equal(error.deterministicPreDispatch, true);
    assert.equal(error.protectedRecovery, false);
    assert.equal(harness.events.some(([kind]) => kind === 'turn/start'), false);
    assert.equal(harness.events.some(([kind]) => kind === 'thread/archive'), true);
    assert.equal(harness.subscriptions.size, 0);
  });

  await t.test('protection stop failure retains exact protected recovery ownership', async () => {
    const harness = createClientHarness({
      setThreadNameError: new Error('name rejected'),
      unsubscribeError: new Error('unsubscribe rejected')
    });
    const error = await captureRejection(runImagegenAppServerAttempt(baseOptions({
      client: harness.client,
      receiptStore: createFakeReceipt(),
      events: harness.events
    })));
    assert.equal(error.code, 'CODEX_MANAGED_THREAD_NAME_FAILED');
    assert.equal(error.deterministicPreDispatch, false);
    assert.equal(error.protectedRecovery, true);
    assert.equal(error.threadId, 'thread-a');
    assert.equal(typeof error.disposeManagedThreadProtection, 'function');
    assert.equal(harness.events.some(([kind]) => kind === 'thread/archive'), false);
    assert.equal(harness.subscriptions.size, 1);
  });
});

test('buffers ultra-fast official events, binds exact identities in order, and records the PNG receipt', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'imagegen-app-server-attempt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'generated_images'));
  await mkdir(path.join(root, 'staging'));
  const generatedImagesRoot = await realpath(path.join(root, 'generated_images'));
  const stagingRoot = await realpath(path.join(root, 'staging'));
  const savedPath = path.join(generatedImagesRoot, 'item-a.png');
  await writeFile(savedPath, PNG);

  const store = createImagegenInvocationReceiptStore({
    receiptFile: path.join(stagingRoot, 'invocation-receipt.v1.json'),
    generatedImagesRoot
  });
  await store.initializeClaim({
    identity: CLAIM_IDENTITY,
    promptSha256: createHash('sha256').update('一只白猫', 'utf8').digest('hex'),
    sourceImageFingerprint: null,
    referenceFingerprints: []
  });
  const receiptEvents = [];
  const receiptStore = Object.freeze({
    ...store,
    async registerInvocation(input) {
      receiptEvents.push(['receipt/register']);
      return store.registerInvocation(input);
    },
    async authorizeTurnStart(input) {
      receiptEvents.push(['receipt/authorize']);
      return store.authorizeTurnStart(input);
    },
    async protectUncertainTurnStart(input) {
      receiptEvents.push(['receipt/protect']);
      return store.protectUncertainTurnStart(input);
    },
    async bindTurn(input) {
      receiptEvents.push(['receipt/bind-turn']);
      return store.bindTurn(input);
    },
    async bindImageStarted(input) {
      receiptEvents.push(['receipt/bind-image']);
      return store.bindImageStarted(input);
    },
    async recordImageCompleted(input) {
      receiptEvents.push(['receipt/record-image']);
      return store.recordImageCompleted(input);
    },
    async readSnapshot() { return store.readSnapshot(); }
  });
  const callbackEvents = [];
  const harness = createClientHarness({
    onStartTurn: async ({ emit }) => {
      await emit(startedNotification());
      await emit(completedNotification({ savedPath }));
      await emit(turnCompletedNotification({ savedPath }));
    }
  });
  const combinedEvents = [];
  const pinAdapter = {
    supported: false,
    async setPinned(threadId, pinned) {
      combinedEvents.push(['pin', threadId, pinned]);
      throw new Error(`unsupported pin RPC must not run: ${threadId}:${pinned}`);
    }
  };
  const result = await runImagegenAppServerAttempt(baseOptions({
    client: harness.client,
    receiptStore,
    pinAdapter,
    overrides: {
      fallbackReadIntervalMs: 100,
      onTurnBound: async (identity) => {
        callbackEvents.push(['turn', identity]);
        receiptEvents.push(['callback/turn']);
      },
      onImageStarted: async (identity) => {
        callbackEvents.push(['image', identity]);
        receiptEvents.push(['callback/image']);
      }
    }
  }));

  assert.equal(result.threadId, 'thread-a');
  assert.equal(result.turnId, 'turn-a');
  assert.equal(result.itemId, 'item-a');
  assert.equal(result.evidence.promptEvidence.actualPromptProven, false);
  assert.deepEqual(result.evidence.missingEvidence, ['actualPrompt', 'trustedFileReceipt']);
  assert.equal(result.receipt.state, 'image_recorded');
  assert.equal(result.receipt.savedPath, savedPath);
  assert.equal(result.receipt.pngSha256, PNG_SHA256);
  assert.deepEqual(callbackEvents.map(([kind]) => kind), ['turn', 'image']);
  assert.deepEqual(callbackEvents[0][1].claimIdentity, CLAIM_IDENTITY);
  assert.deepEqual(callbackEvents[1][1].claimIdentity, CLAIM_IDENTITY);

  const clientKinds = harness.events.map(([kind]) => kind);
  assert.ok(clientKinds.indexOf('subscribe') < clientKinds.indexOf('turn/start'));
  assert.equal(clientKinds.filter((kind) => kind === 'turn/start').length, 1);
  const threadStart = harness.events.find(([kind]) => kind === 'thread/start')[1];
  const turnStart = harness.events.find(([kind]) => kind === 'turn/start')[1];
  assert.ok(threadStart.developerInstructions.endsWith(TURN_INPUT[0].text),
    'the exact frozen request must reach ImageGen through background instructions');
  assert.deepEqual(turnStart.input, [], 'prompts, scripts and warnings must not become user messages');
  assert.equal(Object.hasOwn(turnStart, 'developerInstructions'), false,
    'background instructions belong to thread/start, not the turn payload');
  assert.deepEqual(receiptEvents.map(([kind]) => kind), [
    'receipt/register',
    'receipt/register',
    'receipt/authorize',
    'receipt/bind-turn',
    'callback/turn',
    'receipt/bind-image',
    'callback/image',
    'receipt/record-image'
  ]);
  assert.equal(harness.events.filter(([kind]) => kind === 'thread/read').length, 0);
  assert.equal(
    harness.subscriptions.size,
    1,
    'business observers are disposed while archive protection remains active until finalization'
  );

  await assert.rejects(
    result.finalize({
      terminalName: TERMINAL_NAME,
      businessCommitted: true,
      capacityReleased: false
    }),
    ({ code }) => code === 'CODEX_THREAD_TERMINAL_PROOF_REQUIRED'
  );
  assert.equal(harness.events.some(([kind, , pinned]) => kind === 'pin' && pinned === false), false);
  const finalized = await result.finalize({
    terminalName: TERMINAL_NAME,
    businessCommitted: true,
    capacityReleased: true
  });
  assert.equal(finalized.cleanupComplete, true);
  assert.equal(harness.subscriptions.size, 0);
  assert.deepEqual(combinedEvents, []);
  assert.equal(harness.events.filter(([kind]) => kind === 'thread/archive').length, 1);
  assert.equal(await result.finalize({
    terminalName: TERMINAL_NAME,
    businessCommitted: true,
    capacityReleased: true
  }), finalized);
  assert.equal(harness.events.filter(([kind]) => kind === 'thread/archive').length, 1);
});

test('terminal thread/read is an accepted fallback but raw evidence never replaces the formal lifecycle', async (t) => {
  await t.test('thread/read terminal fallback', async () => {
    const savedPath = path.resolve('.node-test-tmp', 'fallback-item-a.png');
    const receiptEvents = [];
    const receiptStore = createFakeReceipt(receiptEvents);
    const harness = createClientHarness({
      onStartTurn: async ({ emit }) => {
        await emit(startedNotification());
        await emit(completedNotification({ savedPath }));
      },
      readThreadResponse: threadReadResponse({ savedPath })
    });
    const result = await runImagegenAppServerAttempt(baseOptions({
      client: harness.client,
      receiptStore,
      events: harness.events
    }));
    assert.equal(result.evidence.snapshots.turnCompletedVerified, false);
    assert.equal(result.evidence.snapshots.threadReadVerified, true);
    assert.equal(harness.events.filter(([kind]) => kind === 'thread/read').length, 1);
  });

  await t.test('default fallback window outlives a slow terminal turn tail', async () => {
    const savedPath = path.resolve('.node-test-tmp', 'slow-terminal-item-a.png');
    const receiptStore = createFakeReceipt();
    let readAttempts = 0;
    const harness = createClientHarness({
      onStartTurn: async ({ emit }) => {
        await emit(startedNotification());
        await emit(completedNotification({ savedPath }));
      },
      readThreadResponse: () => {
        readAttempts += 1;
        return threadReadResponse({
          savedPath,
          status: readAttempts <= 20 ? 'inProgress' : 'completed'
        });
      }
    });
    const result = await runImagegenAppServerAttempt(baseOptions({
      client: harness.client,
      receiptStore,
      events: harness.events,
      overrides: { fallbackReadMaxAttempts: undefined }
    }));
    assert.equal(result.evidence.snapshots.threadReadVerified, true);
    assert.equal(readAttempts, 21);
  });

  await t.test('summary turn/completed requires the full thread/read fallback', async () => {
    const savedPath = path.resolve('.node-test-tmp', 'summary-turn-item-a.png');
    const receiptStore = createFakeReceipt();
    const summaryTurn = turnCompletedNotification({ savedPath });
    summaryTurn.params.turn.itemsView = 'summary';
    const harness = createClientHarness({
      onStartTurn: async ({ emit }) => {
        await emit(startedNotification());
        await emit(completedNotification({ savedPath }));
        await emit(summaryTurn);
      },
      readThreadResponse: threadReadResponse({ savedPath })
    });
    const result = await runImagegenAppServerAttempt(baseOptions({
      client: harness.client,
      receiptStore,
      events: harness.events
    }));
    assert.equal(result.evidence.snapshots.turnCompletedVerified, false);
    assert.equal(result.evidence.snapshots.threadReadVerified, true);
    assert.equal(harness.events.filter(([kind]) => kind === 'thread/read').length, 1);
  });

  await t.test('summary thread/read remains transient until one exact full snapshot', async () => {
    const savedPath = path.resolve('.node-test-tmp', 'summary-read-item-a.png');
    const receiptStore = createFakeReceipt();
    let readAttempts = 0;
    const summaryRead = threadReadResponse({ savedPath });
    summaryRead.thread.turns[0].itemsView = 'summary';
    const harness = createClientHarness({
      onStartTurn: async ({ emit }) => {
        await emit(startedNotification());
        await emit(completedNotification({ savedPath }));
      },
      readThreadResponse: () => {
        readAttempts += 1;
        return readAttempts === 1 ? summaryRead : threadReadResponse({ savedPath });
      }
    });
    const result = await runImagegenAppServerAttempt(baseOptions({
      client: harness.client,
      receiptStore,
      events: harness.events,
      overrides: { fallbackReadMaxAttempts: 2 }
    }));
    assert.equal(result.evidence.snapshots.threadReadVerified, true);
    assert.equal(readAttempts, 2);
    assert.equal(harness.events.filter(([kind]) => kind === 'thread/read').length, 2);
    assert.equal(harness.events.filter(([kind]) => kind === 'turn/start').length, 1);
  });

  await t.test('fallback deadline bounds a read that never settles', async () => {
    const savedPath = path.resolve('.node-test-tmp', 'blocked-read-item-a.png');
    const receiptStore = createFakeReceipt();
    const harness = createClientHarness({
      onStartTurn: async ({ emit }) => {
        await emit(startedNotification());
        await emit(completedNotification({ savedPath }));
      },
      readThreadResponse: () => new Promise(() => {})
    });
    const startedAt = performance.now();
    const error = await captureRejection(runImagegenAppServerAttempt(baseOptions({
      client: harness.client,
      receiptStore,
      events: harness.events,
      overrides: {
        fallbackReadMaxAttempts: 60,
        fallbackReadDeadlineMs: 25
      }
    })));
    assert.equal(error.code, 'CODEX_IMAGEGEN_EVIDENCE_TERMINAL_SNAPSHOT_MISSING');
    assert.ok(performance.now() - startedAt < 500);
    assert.equal(harness.events.filter(([kind]) => kind === 'thread/read').length, 1);
    assert.equal(harness.events.filter(([kind]) => kind === 'turn/start').length, 1);
    await error.disposeTurnObservers?.();
  });

  await t.test('full turn/completed wins while a fallback read is still pending', async () => {
    const savedPath = path.resolve('.node-test-tmp', 'full-notification-wins-item-a.png');
    const receiptEvents = [];
    const receiptStore = createFakeReceipt(receiptEvents);
    let emitNotification;
    let rejectRead;
    const harness = createClientHarness({
      onStartTurn: async ({ emit }) => {
        emitNotification = emit;
        await emit(startedNotification());
        await emit(completedNotification({ savedPath }));
      },
      readThreadResponse: () => new Promise((_, reject) => { rejectRead = reject; })
    });
    const attempt = runImagegenAppServerAttempt(baseOptions({
      client: harness.client,
      receiptStore,
      events: harness.events,
      overrides: { fallbackReadDeadlineMs: 100 }
    }));
    while (harness.events.every(([kind]) => kind !== 'thread/read')) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    await emitNotification(turnCompletedNotification({ savedPath }));
    const result = await attempt;
    assert.equal(result.evidence.snapshots.turnCompletedVerified, true);
    assert.equal(result.evidence.snapshots.threadReadVerified, false);
    assert.equal(harness.events.filter(([kind]) => kind === 'thread/read').length, 1);
    assert.equal(harness.events.filter(([kind]) => kind === 'turn/start').length, 1);
    assert.equal(receiptEvents.filter(([kind]) => kind === 'receipt/record-image').length, 1);
    rejectRead(Object.assign(new Error('late thread/read rejection'), { method: 'thread/read' }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(receiptEvents.filter(([kind]) => kind === 'receipt/record-image').length, 1);
  });

  await t.test('raw plus terminal without formal items or authoritative thread read remains blocked', async () => {
    const savedPath = path.resolve('.node-test-tmp', 'raw-only-item-a.png');
    const receiptStore = createFakeReceipt();
    const harness = createClientHarness({
      onStartTurn: async ({ emit }) => {
        await emit(rawNotification());
        await emit(turnCompletedNotification({ savedPath }));
      }
    });
    const error = await captureRejection(runImagegenAppServerAttempt(baseOptions({
      client: harness.client,
      receiptStore,
      events: harness.events
    })));
    assert.equal(error.code, 'CODEX_IMAGEGEN_EVIDENCE_TERMINAL_SNAPSHOT_MISSING');
    assert.ok(harness.events.some(([kind]) => kind === 'thread/read'));
    assert.equal(error.protectedRecovery, true);
    await error.disposeTurnObservers?.();
  });

  await t.test('formal items without any terminal proof remain blocked', async () => {
    const savedPath = path.resolve('.node-test-tmp', 'nonterminal-item-a.png');
    const receiptStore = createFakeReceipt();
    const harness = createClientHarness({
      onStartTurn: async ({ emit }) => {
        await emit(startedNotification());
        await emit(completedNotification({ savedPath }));
      },
      readThreadResponse: threadReadResponse({ savedPath, status: 'inProgress' })
    });
    const error = await captureRejection(runImagegenAppServerAttempt(baseOptions({
      client: harness.client,
      receiptStore,
      events: harness.events
    })));
    assert.equal(error.code, 'CODEX_IMAGEGEN_EVIDENCE_TERMINAL_SNAPSHOT_MISSING');
    assert.equal(error.protectedRecovery, true);
    await error.disposeTurnObservers?.();
  });
});

test('a second ImageGen candidate, wrong exact identity, and unknown image drift poison the attempt', async (t) => {
  const scenarios = [
    {
      name: 'second candidate',
      expectedCode: 'CODEX_IMAGEGEN_EVIDENCE_MULTIPLE_IMAGE_CANDIDATES',
      emit: async (emit) => {
        await emit(startedNotification());
        await emit(startedNotification({ itemId: 'item-b' }));
      }
    },
    {
      name: 'conflicting duplicate completion',
      expectedCode: 'CODEX_IMAGEGEN_EVIDENCE_DUPLICATE_CONFLICT',
      emit: async (emit) => {
        await emit(startedNotification());
        await emit(completedNotification({
          savedPath: path.resolve('.node-test-tmp', 'first-completion.png')
        }));
        await emit(completedNotification({
          savedPath: path.resolve('.node-test-tmp', 'conflicting-completion.png')
        }));
      }
    },
    {
      name: 'wrong turn identity',
      expectedCode: 'CODEX_IMAGEGEN_EVIDENCE_IDENTITY_CONFLICT',
      emit: async (emit) => {
        await emit(startedNotification({ turnId: 'turn-other' }));
      }
    },
    {
      name: 'wrong thread identity',
      expectedCode: 'CODEX_IMAGEGEN_EVIDENCE_IDENTITY_CONFLICT',
      emit: async (emit) => {
        await emit(startedNotification({ threadId: 'thread-other' }));
      }
    },
    {
      name: 'unknown image-related method',
      expectedCode: 'CODEX_IMAGEGEN_EVIDENCE_SCHEMA_DRIFT',
      emit: async (emit) => {
        await emit(startedNotification());
        await emit({
          method: 'item/imageGeneration/mystery',
          params: { threadId: 'thread-a', turnId: 'turn-a', itemId: 'item-a' }
        });
      }
    }
  ];
  for (const scenario of scenarios) {
    await t.test(scenario.name, async () => {
      const receiptStore = createFakeReceipt();
      const harness = createClientHarness({
        onStartTurn: async ({ emit }) => scenario.emit(emit)
      });
      const error = await captureRejection(runImagegenAppServerAttempt(baseOptions({
        client: harness.client,
        receiptStore,
        events: harness.events,
        overrides: { fallbackReadMaxAttempts: 1 }
      })));
      assert.equal(error.code, scenario.expectedCode);
      assert.equal(error.protectedRecovery, true);
      assert.deepEqual(error.claimIdentity, CLAIM_IDENTITY);
      assert.equal(error.threadId, 'thread-a');
      assert.equal(error.turnId, 'turn-a');
      await error.disposeTurnObservers?.();
      assert.equal(harness.events.filter(([kind]) => kind === 'turn/start').length, 1);
    });
  }
});

test('pre-bind notification buffer overflow is permanent and never triggers another turn/start', async () => {
  const receiptStore = createFakeReceipt();
  const harness = createClientHarness({
    onStartTurn: async ({ emit }) => {
      await emit({
        method: 'turn/started',
        params: { threadId: 'thread-a', turn: { id: 'turn-a' } }
      });
      await emit({
        method: 'turn/started',
        params: { threadId: 'thread-a', turn: { id: 'turn-a' } }
      });
    }
  });
  const error = await captureRejection(runImagegenAppServerAttempt(baseOptions({
    client: harness.client,
    receiptStore,
    events: harness.events,
    overrides: { maxBufferedNotifications: 1 }
  })));
  assert.equal(error.code, 'CODEX_IMAGEGEN_EVIDENCE_BUFFER_OVERFLOW');
  assert.equal(error.protectedRecovery, true);
  assert.equal(harness.events.filter(([kind]) => kind === 'turn/start').length, 1);
  await error.disposeTurnObservers?.();
});

test('malformed complete claim fence fails before every client, receipt, observer, or callback side effect', async () => {
  const effects = [];
  const error = await captureRejection(runImagegenAppServerAttempt({
    pinAdapter: { supported: false },
    claimIdentity: { ...CLAIM_IDENTITY, nonce: undefined },
    client: new Proxy({}, {
      get() { effects.push('client'); return async () => {}; }
    }),
    receiptStore: new Proxy({}, {
      get() { effects.push('receipt'); return async () => {}; }
    }),
    onTurnBound: async () => { effects.push('turn callback'); },
    onImageStarted: async () => { effects.push('image callback'); }
  }));
  assert.equal(error.code, 'CLAIM_FENCE_INVALID');
  assert.deepEqual(effects, []);
});

test('turn/start uncertainty persists the one-shot gate and never retries or settles', async () => {
  const startError = Object.assign(new Error('connection closed after write'), {
    code: 'CODEX_APP_SERVER_CONNECTION_CLOSED',
    method: 'turn/start',
    requestId: 17,
    outcomeUnknown: true,
    runtimeGeneration: CLAIM_IDENTITY.runtimeGeneration,
    connectionEpoch: 4
  });
  const harness = createClientHarness({ startTurnError: startError });
  const receiptStore = createFakeReceipt(harness.events);
  const error = await captureRejection(runImagegenAppServerAttempt(baseOptions({
    client: harness.client,
    receiptStore,
    events: harness.events
  })));
  assert.equal(error.code, 'CODEX_MANAGED_TURN_START_FAILED');
  assert.equal(error.outcomeUnknown, true);
  assert.equal(error.protectionPersisted, true);
  assert.equal(error.protectedRecovery, true);
  assert.equal(harness.events.filter(([kind]) => kind === 'turn/start').length, 1);
  assert.ok(
    harness.events.findIndex(([kind]) => kind === 'subscribe')
      < harness.events.findIndex(([kind]) => kind === 'receipt/authorize')
  );
  assert.ok(
    harness.events.findIndex(([kind]) => kind === 'receipt/authorize')
      < harness.events.findIndex(([kind]) => kind === 'turn/start')
  );
  assert.deepEqual(harness.events.filter(([kind]) => kind.startsWith('receipt/'))
    .map(([kind]) => kind), [
    'receipt/register',
    'receipt/register',
    'receipt/authorize',
    'receipt/protect'
  ]);
  assert.equal(harness.events.some(([kind]) => kind === 'receipt/record-image'), false);
  assert.equal(typeof error.disposeTurnObservers, 'function');
  await error.disposeTurnObservers();
});

test('only an exact cross-verified official usage-limit terminal is trusted', async (t) => {
  const scenarios = [
    {
      name: 'turn/completed terminal snapshot',
      harness: () => createClientHarness({
        onStartTurn: async ({ emit }) => {
          await emit(startedNotification());
          await emit(completedNotification({
            savedPath: null,
            status: 'failed',
            result: '',
            failure: USAGE_LIMIT_FAILURE
          }));
          await emit(turnCompletedNotification({
            savedPath: null,
            status: 'failed',
            itemStatus: 'failed',
            result: '',
            failure: USAGE_LIMIT_FAILURE
          }));
        }
      })
    },
    {
      name: 'terminal thread/read fallback',
      harness: () => createClientHarness({
        onStartTurn: async ({ emit }) => {
          await emit(startedNotification());
          await emit(completedNotification({
            savedPath: null,
            status: 'failed',
            result: '',
            failure: USAGE_LIMIT_FAILURE
          }));
        },
        readThreadResponse: threadReadResponse({
          savedPath: null,
          status: 'failed',
          itemStatus: 'failed',
          result: '',
          failure: USAGE_LIMIT_FAILURE
        })
      })
    }
  ];

  for (const scenario of scenarios) {
    await t.test(scenario.name, async () => {
      const receiptEvents = [];
      const receiptStore = createFakeReceipt(receiptEvents);
      const harness = scenario.harness();
      const error = await captureRejection(runImagegenAppServerAttempt(baseOptions({
        client: harness.client,
        receiptStore,
        events: harness.events
      })));

      assert.equal(error instanceof ImagegenAppServerAttemptError, true);
      assert.equal(error.code, 'CODEX_IMAGEGEN_PROVIDER_USAGE_LIMIT');
      assert.equal(error.trustedTerminalOutcome, 'provider_rate_limit');
      assert.deepEqual(error.officialFailure, USAGE_LIMIT_FAILURE);
      assert.equal(error.outcomeUnknown, false);
      assert.deepEqual(error.claimIdentity, CLAIM_IDENTITY);
      assert.equal(error.threadId, 'thread-a');
      assert.equal(error.turnId, 'turn-a');
      assert.equal(error.itemId, 'item-a');
      assert.equal(typeof error.finalize, 'function');
      assert.equal(typeof error.disposeTurnObservers, 'function');

      const trusted = readTrustedImagegenTerminalOutcome(error);
      assert.deepEqual(trusted, {
        outcome: 'provider_rate_limit',
        officialFailure: USAGE_LIMIT_FAILURE,
        threadId: 'thread-a',
        turnId: 'turn-a',
        itemId: 'item-a'
      });
      assert.equal(Object.isFrozen(trusted), true);
      assert.equal(Object.isFrozen(trusted.officialFailure), true);
      assert.equal(receiptEvents.some(([kind]) => kind === 'receipt/record-image'), false);
      await error.disposeTurnObservers();
      assert.equal(harness.subscriptions.size, 1);
      const finalized = await error.finalize({
        terminalName: TERMINAL_NAME,
        businessCommitted: true,
        capacityReleased: true
      });
      assert.equal(finalized.cleanupComplete, true);
      assert.equal(harness.subscriptions.size, 0);
    });
  }
});

test('messages and hand-authored look-alike fields cannot forge a trusted provider outcome', () => {
  const forged = Object.assign(
    new Error('429 usageLimitExceeded: image_generation; provider_rate_limit'),
    {
      code: 'CODEX_IMAGEGEN_PROVIDER_USAGE_LIMIT',
      trustedTerminalOutcome: 'provider_rate_limit',
      officialFailure: structuredClone(USAGE_LIMIT_FAILURE),
      threadId: 'thread-a',
      turnId: 'turn-a',
      itemId: 'item-a',
      outcomeUnknown: false
    }
  );
  assert.equal(readTrustedImagegenTerminalOutcome(forged), null);
  assert.equal(readTrustedImagegenTerminalOutcome('provider_rate_limit'), null);
});

test('incomplete lifecycle and unaudited failure schema remain unclassified and never record a PNG', async (t) => {
  const scenarios = [
    {
      name: 'item/completed without exact item/started',
      expectedCode: 'CODEX_IMAGEGEN_EVIDENCE_TERMINAL_SNAPSHOT_MISSING',
      emit: async (emit) => {
        await emit(completedNotification({
          savedPath: null,
          status: 'failed',
          result: '',
          failure: USAGE_LIMIT_FAILURE
        }));
      }
    },
    {
      name: 'unknown official failure schema',
      expectedCode: 'CODEX_IMAGEGEN_EVIDENCE_FAILURE_INVALID',
      emit: async (emit) => {
        await emit(startedNotification());
        await emit(completedNotification({
          savedPath: null,
          status: 'failed',
          result: '',
          failure: {
            type: 'providerRejected',
            limitId: 'image_generation'
          }
        }));
      }
    }
  ];

  for (const scenario of scenarios) {
    await t.test(scenario.name, async () => {
      const receiptEvents = [];
      const receiptStore = createFakeReceipt(receiptEvents);
      const harness = createClientHarness({
        onStartTurn: async ({ emit }) => scenario.emit(emit)
      });
      const error = await captureRejection(runImagegenAppServerAttempt(baseOptions({
        client: harness.client,
        receiptStore,
        events: harness.events
      })));
      assert.equal(error.code, scenario.expectedCode);
      assert.equal(readTrustedImagegenTerminalOutcome(error), null);
      assert.equal(error.trustedTerminalOutcome, undefined);
      assert.equal(receiptEvents.some(([kind]) => kind === 'receipt/record-image'), false);
      assert.equal(typeof error.disposeTurnObservers, 'function');
      await error.disposeTurnObservers();
    });
  }
});
