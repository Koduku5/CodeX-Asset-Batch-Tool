import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { createJsonlRpcConnection } from '../src/server/codex-app-server/jsonl-rpc-connection.mjs';
import { createAppServerNotificationRouter } from '../src/server/codex-app-server/notification-router.mjs';

const tick = () => new Promise((resolve) => setImmediate(resolve));

const createHarness = (options = {}) => {
  const child = new EventEmitter();
  child.stdout = options.input ?? new PassThrough();
  child.stdin = options.output ?? new PassThrough();
  child.stderr = options.errorInput ?? new PassThrough();
  child.killCalls = 0;
  child.kill = () => { child.killCalls += 1; return true; };
  const written = [];
  let writtenRemainder = '';
  child.stdin.on?.('data', (chunk) => {
    writtenRemainder += Buffer.from(chunk).toString('utf8');
    const lines = writtenRemainder.split('\n');
    writtenRemainder = lines.pop();
    for (const line of lines) if (line) written.push(JSON.parse(line));
  });
  const connection = createJsonlRpcConnection({
    child,
    runtimeGeneration: 'generation-a',
    connectionEpoch: 7,
    requestTimeoutMs: 5_000,
    ...options,
    input: child.stdout,
    output: child.stdin,
    errorInput: child.stderr
  });
  return { child, connection, input: child.stdout, output: child.stdin, stderr: child.stderr, written };
};

const writeMessage = (input, message, ending = '\n') => {
  input.write(Buffer.from(`${JSON.stringify(message)}${ending}`, 'utf8'));
};

test('strict JSONL decoding preserves chunked UTF-8 and resolves out-of-order LF/CRLF responses', async () => {
  const { connection, input, written } = createHarness();
  const first = connection.request('thread/read', { threadId: '线程-一' });
  const second = connection.request('model/list', {});
  await tick();
  assert.deepEqual(written.map(({ id, method }) => [id, method]), [
    [1, 'thread/read'], [2, 'model/list']
  ]);

  const response = Buffer.from(`${JSON.stringify({ id: 2, result: { label: '图像🙂' } })}\r\n`, 'utf8');
  const emoji = Buffer.from('🙂', 'utf8');
  const emojiOffset = response.indexOf(emoji);
  input.write(response.subarray(0, emojiOffset + 1));
  input.write(response.subarray(emojiOffset + 1, emojiOffset + 3));
  input.write(response.subarray(emojiOffset + 3));
  writeMessage(input, { id: 1, result: { thread: '线程-一' } });

  assert.deepEqual(await second, { label: '图像🙂' });
  assert.deepEqual(await first, { thread: '线程-一' });
  assert.equal(connection.pendingCount, 0);
  connection.close();
});

test('known responses require exactly one result/error and remote errors are proven outcomes', async () => {
  const { connection, input } = createHarness();
  const request = connection.request('turn/start', {});
  await tick();
  writeMessage(input, { id: 1, error: { code: -32000, message: 'turn rejected' } });
  await assert.rejects(request, (error) => {
    assert.equal(error.code, 'APP_SERVER_RPC_ERROR');
    assert.equal(error.method, 'turn/start');
    assert.equal(error.requestId, 1);
    assert.equal(error.runtimeGeneration, 'generation-a');
    assert.equal(error.connectionEpoch, 7);
    assert.equal(error.outcomeUnknown, false);
    assert.deepEqual(error.rpcError, { code: -32000, message: 'turn rejected' });
    return true;
  });
  connection.close();
});

test('unknown and duplicate response identifiers fail closed without accepting another result', async () => {
  const unknown = createHarness();
  const unknownClose = once(unknown.connection, 'close');
  writeMessage(unknown.input, { id: 991, result: {} });
  const [unknownError] = await unknownClose;
  assert.equal(unknownError.code, 'APP_SERVER_UNKNOWN_RESPONSE_ID');
  assert.equal(unknown.connection.closed, true);

  const duplicate = createHarness();
  const request = duplicate.connection.request('account/read', {});
  await tick();
  const duplicateClose = once(duplicate.connection, 'close');
  duplicate.input.write(Buffer.from([
    `${JSON.stringify({ id: 1, result: { ok: true } })}\n`,
    `${JSON.stringify({ id: 1, result: { ok: false } })}\n`
  ].join(''), 'utf8'));
  assert.deepEqual(await request, { ok: true });
  const [duplicateError] = await duplicateClose;
  assert.equal(duplicateError.code, 'APP_SERVER_UNKNOWN_RESPONSE_ID');
  assert.equal(duplicate.connection.closed, true);
});

test('malformed JSON, empty/non-object lines, duplicate result/error, and invalid UTF-8 are fatal', async (t) => {
  const cases = [
    ['malformed JSON', Buffer.from('{"id":\n'), 'APP_SERVER_MALFORMED_JSON'],
    ['empty line', Buffer.from('\n'), 'APP_SERVER_EMPTY_JSONL_LINE'],
    ['array line', Buffer.from('[]\n'), 'APP_SERVER_JSONL_OBJECT_REQUIRED'],
    ['two outcomes', Buffer.from('{"id":1,"result":{},"error":{}}\n'), 'APP_SERVER_MALFORMED_RPC_MESSAGE'],
    ['no outcome', Buffer.from('{"id":1}\n'), 'APP_SERVER_MALFORMED_RPC_MESSAGE'],
    ['invalid UTF-8', Buffer.from([0xc3, 0x28, 0x0a]), 'APP_SERVER_INVALID_UTF8']
  ];
  for (const [name, bytes, expectedCode] of cases) {
    await t.test(name, async () => {
      const harness = createHarness();
      const closed = once(harness.connection, 'close');
      harness.input.write(bytes);
      const [error] = await closed;
      assert.equal(error.code, expectedCode);
      assert.equal(error.outcomeUnknown, true);
      assert.equal(harness.child.killCalls, 1);
    });
  }
});

test('oversized inbound and outbound lines fail before unbounded buffering or write', async () => {
  const inbound = createHarness({ maxLineBytes: 64 });
  const closed = once(inbound.connection, 'close');
  inbound.input.write(Buffer.from(`{"method":"event","params":{"text":"${'x'.repeat(80)}`));
  const [inboundError] = await closed;
  assert.equal(inboundError.code, 'APP_SERVER_JSONL_LINE_TOO_LARGE');

  const outbound = createHarness({ maxLineBytes: 64 });
  await assert.rejects(
    outbound.connection.request('turn/start', { prompt: 'x'.repeat(80) }),
    (error) => error.code === 'APP_SERVER_OUTBOUND_LINE_TOO_LARGE'
      && error.outcomeUnknown === false
      && error.requestId === 1
  );
  await tick();
  assert.deepEqual(outbound.written, []);
  assert.equal(outbound.connection.closed, false);
  outbound.connection.close();
});

test('default transport accepts bounded ImageGen-sized JSONL records', async () => {
  const harness = createHarness();
  const notifications = [];
  const unsubscribe = harness.connection.subscribeNotifications(
    { threadId: 'thread-image' },
    (notification) => notifications.push(notification)
  );
  const imageResult = 'x'.repeat((1024 * 1024) + 1);

  writeMessage(harness.input, {
    method: 'item/completed',
    params: {
      threadId: 'thread-image',
      turnId: 'turn-image',
      item: {
        id: 'item-image',
        type: 'imageGeneration',
        status: 'completed',
        result: imageResult
      }
    }
  });
  await harness.connection.notificationRouter.whenIdle();

  assert.equal(harness.connection.maxLineBytes, 32 * 1024 * 1024);
  assert.equal(harness.connection.maxOutboundLineBytes, 1024 * 1024);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].params.item.result.length, imageResult.length);
  assert.equal(harness.connection.closed, false);
  unsubscribe();
  harness.connection.close();
});

test('large notification retention is bounded by cumulative queued bytes', async () => {
  const harness = createHarness({ maxQueuedNotificationBytes: 512 * 1024 });
  let releaseSubscriber;
  const blocked = new Promise((resolve) => { releaseSubscriber = resolve; });
  harness.connection.subscribeNotifications({}, async () => blocked);
  const notification = {
    method: 'item/completed',
    params: {
      threadId: 'thread-image',
      turnId: 'turn-image',
      item: {
        id: 'item-image',
        type: 'imageGeneration',
        status: 'completed',
        result: 'x'.repeat(300 * 1024)
      }
    }
  };
  writeMessage(harness.input, notification);
  await tick();
  const closed = once(harness.connection, 'close');
  writeMessage(harness.input, notification);
  const [error] = await closed;
  assert.equal(error.code, 'APP_SERVER_NOTIFICATION_QUEUE_BYTES_LIMIT');
  assert.equal(error.details.maxQueuedNotificationBytes, 512 * 1024);
  assert.ok(error.details.queuedNotificationBytes > 300 * 1024);
  assert.equal(harness.connection.closed, true);
  releaseSubscriber();
  await tick();
  assert.equal(harness.connection.queuedNotificationBytes, 0);
});

test('server requests receive an explicit unsupported response while notifications remain ordered', async () => {
  const notifications = [];
  const { connection, input, written } = createHarness({
    onNotification: (_notification, route) => notifications.push(route)
  });
  writeMessage(input, {
    jsonrpc: '2.0', id: 'server-1', method: 'workspace/ask', params: { value: true }
  });
  input.write(Buffer.from([
    `${JSON.stringify({ method: 'turn/started', params: { threadId: 'thread-1', turnId: 'turn-1' } })}\n`,
    `${JSON.stringify({ method: 'item/completed', params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'item-1' } })}\n`
  ].join('')));
  await tick();
  await connection.notificationRouter.whenIdle();
  assert.deepEqual(written, [{
    jsonrpc: '2.0',
    id: 'server-1',
    error: { code: -32601, message: 'Client does not support server requests' }
  }]);
  assert.deepEqual(notifications.map(({ method, turnId, itemId }) => [method, turnId, itemId]), [
    ['turn/started', 'turn-1', null],
    ['item/completed', 'turn-1', 'item-1']
  ]);
  connection.close();
});

test('stdin writes serialize across backpressure and request concurrency is bounded', async () => {
  class BackpressuredOutput extends EventEmitter {
    constructor() {
      super();
      this.writes = [];
      this.calls = 0;
    }

    write(bytes) {
      this.calls += 1;
      this.writes.push(JSON.parse(Buffer.from(bytes).toString('utf8')));
      return this.calls !== 1;
    }

    destroy() {}
  }
  const output = new BackpressuredOutput();
  const harness = createHarness({ output, maxConcurrentRequests: 1 });
  const firstWrite = harness.connection.notify('initialized', {});
  const secondWrite = harness.connection.notify('client/ready', {});
  await tick();
  assert.deepEqual(output.writes.map(({ method }) => method), ['initialized']);
  output.emit('drain');
  await Promise.all([firstWrite, secondWrite]);
  assert.deepEqual(output.writes.map(({ method }) => method), ['initialized', 'client/ready']);

  const pending = harness.connection.request('model/list', {});
  await assert.rejects(
    harness.connection.request('account/read', {}),
    ({ code, outcomeUnknown }) => code === 'APP_SERVER_CONCURRENCY_LIMIT' && outcomeUnknown === false
  );
  await tick();
  writeMessage(harness.input, { id: 1, result: [] });
  assert.deepEqual(await pending, []);
  harness.connection.close();
});

test('request identifiers increase safely and fail locally instead of wrapping', async () => {
  const harness = createHarness({ initialRequestId: Number.MAX_SAFE_INTEGER });
  const last = harness.connection.request('model/list', {});
  await tick();
  assert.equal(harness.written[0].id, Number.MAX_SAFE_INTEGER);
  await assert.rejects(
    harness.connection.request('account/read', {}),
    ({ code, outcomeUnknown }) => code === 'APP_SERVER_REQUEST_ID_EXHAUSTED'
      && outcomeUnknown === false
  );
  writeMessage(harness.input, { id: Number.MAX_SAFE_INTEGER, result: [] });
  assert.deepEqual(await last, []);
  harness.connection.close();
});

test('stderr uses an independent bounded tail while stdout RPC continues concurrently', async () => {
  const { connection, input, stderr } = createHarness({ maxStderrBytes: 8 });
  const request = connection.request('model/list', {});
  stderr.write('12345');
  await tick();
  stderr.write('67890');
  writeMessage(input, { id: 1, result: ['model-a'] });
  assert.deepEqual(await request, ['model-a']);
  assert.equal(connection.getStderrTail(), '34567890');
  assert.equal(connection.closed, false);
  connection.close();
});

test('timeouts and process exits reject every pending call as uncertain with full fence metadata', async () => {
  const timed = createHarness({ requestTimeoutMs: 20 });
  const timedRequest = timed.connection.request('turn/start', {});
  await assert.rejects(timedRequest, (error) => {
    assert.equal(error.code, 'APP_SERVER_REQUEST_TIMEOUT');
    assert.equal(error.method, 'turn/start');
    assert.equal(error.requestId, 1);
    assert.equal(error.runtimeGeneration, 'generation-a');
    assert.equal(error.connectionEpoch, 7);
    assert.equal(error.outcomeUnknown, true);
    return true;
  });
  assert.equal(timed.connection.closed, true);

  const exited = createHarness();
  const first = exited.connection.request('thread/start', {});
  const second = exited.connection.request('turn/start', {});
  await tick();
  exited.child.emit('close', 17, 'SIGTERM');
  for (const [promise, method, requestId] of [
    [first, 'thread/start', 1], [second, 'turn/start', 2]
  ]) {
    await assert.rejects(promise, (error) => {
      assert.equal(error.code, 'APP_SERVER_PROCESS_EXITED');
      assert.equal(error.method, method);
      assert.equal(error.requestId, requestId);
      assert.equal(error.runtimeGeneration, 'generation-a');
      assert.equal(error.connectionEpoch, 7);
      assert.equal(error.outcomeUnknown, true);
      return true;
    });
  }
});

test('a replacement connection never replays uncertain work from the closed epoch', async () => {
  const oldConnection = createHarness();
  const uncertain = oldConnection.connection.request('turn/start', { prompt: 'only-once' });
  await tick();
  assert.equal(oldConnection.written.length, 1);
  oldConnection.child.emit('close', 1, null);
  await assert.rejects(uncertain, ({ outcomeUnknown }) => outcomeUnknown === true);

  const replacement = createHarness({ connectionEpoch: 8 });
  await tick();
  assert.deepEqual(replacement.written, []);
  const explicit = replacement.connection.request('model/list', {});
  await tick();
  assert.deepEqual(replacement.written.map(({ method }) => method), ['model/list']);
  writeMessage(replacement.input, { id: 1, result: [] });
  await explicit;
  replacement.connection.close();
});

test('stale-epoch responses are not admitted and runtime generation binds only once while idle', async () => {
  let currentEpoch = true;
  const harness = createHarness({
    runtimeGeneration: null,
    isCurrentEpoch: () => currentEpoch
  });
  assert.equal(harness.connection.runtimeGeneration, null);
  assert.equal(harness.connection.bindRuntimeGeneration('generation-bound'), 'generation-bound');
  assert.equal(harness.connection.setRuntimeGeneration('generation-bound'), 'generation-bound');
  assert.throws(
    () => harness.connection.bindRuntimeGeneration('generation-other'),
    ({ code }) => code === 'APP_SERVER_RUNTIME_GENERATION_ALREADY_BOUND'
  );

  const request = harness.connection.request('account/read', {});
  await tick();
  currentEpoch = false;
  writeMessage(harness.input, { id: 1, result: { account: null } });
  await assert.rejects(request, (error) => {
    assert.equal(error.code, 'APP_SERVER_STALE_CONNECTION_EPOCH');
    assert.equal(error.method, 'account/read');
    assert.equal(error.requestId, 1);
    assert.equal(error.runtimeGeneration, 'generation-bound');
    assert.equal(error.connectionEpoch, 7);
    assert.equal(error.outcomeUnknown, true);
    return true;
  });
  assert.equal(harness.connection.closed, true);
});

test('stale-epoch notifications are rejected before any subscriber can observe them', async () => {
  let currentEpoch = true;
  const harness = createHarness({ isCurrentEpoch: () => currentEpoch });
  const observed = [];
  harness.connection.on('notification', (notification) => observed.push(notification));
  const closed = once(harness.connection, 'close');
  currentEpoch = false;
  writeMessage(harness.input, {
    method: 'item/completed',
    params: { threadId: 'thread-old', turnId: 'turn-old', item: { id: 'item-old' } }
  });
  const [error] = await closed;
  assert.equal(error.code, 'APP_SERVER_STALE_CONNECTION_EPOCH');
  assert.equal(error.runtimeGeneration, 'generation-a');
  assert.equal(error.connectionEpoch, 7);
  assert.equal(error.outcomeUnknown, true);
  assert.deepEqual(error.details, { inboundMessageRejected: true });
  assert.deepEqual(observed, []);
});

test('fixed notification subscriptions filter delivery and are removed on unsubscribe or close', async () => {
  const harness = createHarness();
  const archived = [];
  const deleted = [];
  const all = [];
  const initialSubscriptionCount = harness.connection.notificationRouter.subscriptionCount;
  assert.throws(
    () => harness.connection.subscribeNotifications({ threadID: 'thread-1' }, () => {}),
    TypeError
  );
  assert.throws(
    () => harness.connection.subscribeNotifications({ threadId: undefined }, () => {}),
    TypeError
  );
  assert.throws(
    () => harness.connection.subscribeNotifications(new Date(), () => {}),
    TypeError
  );
  assert.equal(harness.connection.notificationRouter.subscriptionCount, initialSubscriptionCount);
  harness.connection.subscribeNotifications({}, (notification) => all.push(notification.method));
  const unsubscribeArchived = harness.connection.subscribeNotifications({
    method: 'thread/archived', threadId: 'thread-1'
  }, (notification) => archived.push(notification.params.threadId));
  harness.connection.subscribeNotifications('thread/deleted', (notification) => {
    deleted.push(notification.params.threadId);
  });

  writeMessage(harness.input, { method: 'thread/archived', params: { threadId: 'thread-2' } });
  writeMessage(harness.input, { method: 'thread/archived', params: { threadId: 'thread-1' } });
  writeMessage(harness.input, { method: 'thread/deleted', params: { threadId: 'thread-1' } });
  await harness.connection.notificationRouter.whenIdle();
  assert.deepEqual(archived, ['thread-1']);
  assert.deepEqual(deleted, ['thread-1']);
  assert.deepEqual(all, ['thread/archived', 'thread/archived', 'thread/deleted']);
  assert.equal(unsubscribeArchived(), true);
  assert.equal(unsubscribeArchived(), false);

  writeMessage(harness.input, { method: 'thread/archived', params: { threadId: 'thread-1' } });
  await harness.connection.notificationRouter.whenIdle();
  assert.deepEqual(archived, ['thread-1']);
  harness.connection.close();
  assert.equal(harness.connection.notificationRouter.subscriptionCount, 0);
  assert.throws(
    () => harness.connection.subscribeNotifications({}, () => {}),
    ({ code, outcomeUnknown }) => code === 'APP_SERVER_CONNECTION_CLOSED'
      && outcomeUnknown === false
  );
});

test('shared notification routers retain only live connection and external subscriptions across epochs', async () => {
  const router = createAppServerNotificationRouter();
  const first = createHarness({ notificationRouter: router, connectionEpoch: 11 });
  const second = createHarness({ notificationRouter: router, connectionEpoch: 12 });
  const firstObserved = [];
  const secondObserved = [];
  const externalObserved = [];
  const unsubscribeFirst = first.connection.subscribeNotifications('thread/archived', ({ params }) => {
    firstObserved.push(params.threadId);
  });
  second.connection.subscribeNotifications('thread/archived', ({ params }) => {
    secondObserved.push(params.threadId);
  });
  const unsubscribeExternal = router.subscribe('thread/archived', ({ params }) => {
    externalObserved.push(params.threadId);
  });
  assert.equal(router.subscriptionCount, 5);

  first.connection.close();
  assert.equal(unsubscribeFirst(), false);
  assert.equal(router.closed, false);
  assert.equal(router.subscriptionCount, 3);
  await router.route({ method: 'thread/archived', params: { threadId: 'thread-after-first' } });
  await router.whenIdle();
  assert.deepEqual(firstObserved, []);
  assert.deepEqual(secondObserved, ['thread-after-first']);
  assert.deepEqual(externalObserved, ['thread-after-first']);

  const secondEpochExtra = [];
  second.connection.subscribeNotifications('thread/deleted', ({ params }) => {
    secondEpochExtra.push(params.threadId);
  });
  await router.route({ method: 'thread/deleted', params: { threadId: 'thread-second-epoch' } });
  await router.whenIdle();
  assert.deepEqual(secondEpochExtra, ['thread-second-epoch']);
  second.connection.close();
  assert.equal(router.closed, false);
  assert.equal(router.subscriptionCount, 1);
  await router.route({ method: 'thread/archived', params: { threadId: 'thread-external-only' } });
  await router.whenIdle();
  assert.deepEqual(secondObserved, ['thread-after-first']);
  assert.deepEqual(externalObserved, ['thread-after-first', 'thread-external-only']);
  assert.equal(unsubscribeExternal(), true);
  assert.equal(router.subscriptionCount, 0);
  router.close();
});

test('shared-router delivery snapshots cannot first invoke a connection after close', async () => {
  const router = createAppServerNotificationRouter();
  let releaseBlocker;
  let markBlockerStarted;
  const blockerStarted = new Promise((resolve) => { markBlockerStarted = resolve; });
  const blockerRelease = new Promise((resolve) => { releaseBlocker = resolve; });
  const unsubscribeBlocker = router.subscribe({}, async () => {
    markBlockerStarted();
    await blockerRelease;
  });
  const forwarded = [];
  const subscribed = [];
  const harness = createHarness({
    notificationRouter: router,
    onNotification: ({ method }) => forwarded.push(method)
  });
  harness.connection.subscribeNotifications({}, ({ method }) => subscribed.push(method));

  const routed = router.route({
    method: 'thread/archived',
    params: { threadId: 'thread-snapshot' }
  });
  await blockerStarted;
  harness.connection.close();
  assert.equal(router.subscriptionCount, 1);
  releaseBlocker();
  await routed;

  assert.deepEqual(forwarded, []);
  assert.deepEqual(subscribed, []);
  assert.equal(unsubscribeBlocker(), true);
  router.close();
});

test('an in-flight shared-router snapshot honors direct unsubscribe before listener entry', async () => {
  const router = createAppServerNotificationRouter();
  let releaseBlocker;
  let markBlockerStarted;
  const blockerStarted = new Promise((resolve) => { markBlockerStarted = resolve; });
  const blockerRelease = new Promise((resolve) => { releaseBlocker = resolve; });
  router.subscribe({}, async () => {
    markBlockerStarted();
    await blockerRelease;
  });
  const harness = createHarness({ notificationRouter: router });
  const subscribed = [];
  const unsubscribe = harness.connection.subscribeNotifications({}, ({ method }) => {
    subscribed.push(method);
  });

  const routed = router.route({ method: 'thread/deleted', params: { threadId: 'thread-old' } });
  await blockerStarted;
  assert.equal(unsubscribe(), true);
  releaseBlocker();
  await routed;
  assert.deepEqual(subscribed, []);

  harness.connection.close();
  router.close();
});

test('a provisional runtime generation cannot bind while handshake requests remain pending', async () => {
  const harness = createHarness({ runtimeGeneration: null });
  const request = harness.connection.request('model/list', {});
  assert.throws(
    () => harness.connection.bindRuntimeGeneration('generation-after-probe'),
    ({ code }) => code === 'APP_SERVER_RUNTIME_GENERATION_BIND_BUSY'
  );
  await tick();
  writeMessage(harness.input, { id: 1, result: [] });
  await request;
  assert.equal(
    harness.connection.bindRuntimeGeneration('generation-after-probe'),
    'generation-after-probe'
  );
  harness.connection.close();
});

test('close removes stream/process listeners, cancels pending calls, and is idempotent', async () => {
  const harness = createHarness();
  const pending = harness.connection.request('turn/start', {});
  await tick();
  harness.connection.close('shutdown');
  harness.connection.close('again');
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, 'APP_SERVER_CONNECTION_CLOSED');
    assert.equal(error.method, 'turn/start');
    assert.equal(error.requestId, 1);
    assert.equal(error.outcomeUnknown, true);
    return true;
  });
  assert.equal(harness.connection.pendingCount, 0);
  assert.equal(harness.input.listenerCount('data'), 0);
  assert.equal(harness.child.listenerCount('close'), 0);
  assert.equal(harness.child.killCalls, 1);
});
