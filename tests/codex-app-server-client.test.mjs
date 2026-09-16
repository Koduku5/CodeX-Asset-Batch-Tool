import assert from 'node:assert/strict';
import test from 'node:test';

import { probeCodexAppServer } from '../src/server/codex-app-server/capability-probe.mjs';
import { createCodexAppServerClient } from '../src/server/codex-app-server/client.mjs';
import {
  CodexAppServerRpcError,
  CodexAppServerTransportError
} from '../src/server/codex-app-server/errors.mjs';

const createConnection = (responses) => {
  const calls = [];
  const subscriptions = [];
  let generation = null;
  const connection = {
    closed: false,
    request: async (method, params) => {
      calls.push(['request', method, params]);
      const response = responses[method];
      if (response instanceof Error) throw response;
      return typeof response === 'function' ? response(params) : response;
    },
    notify: async (method, params) => { calls.push(['notify', method, params]); },
    subscribeNotifications: (filter, listener) => {
      const subscription = { filter, listener, active: true };
      subscriptions.push(subscription);
      return () => {
        if (!subscription.active) return false;
        subscription.active = false;
        return true;
      };
    },
    close: () => { connection.closed = true; },
    bindRuntimeGeneration: (next) => { generation = next; }
  };
  return { connection, calls, subscriptions, get generation() { return generation; } };
};

test('closed business analysis can set bounded base instructions without inheriting coding instructions', async () => {
  const fixture = createConnection({ 'thread/start': { thread: { id: 'business' } } });
  const client = createCodexAppServerClient({ connection: fixture.connection });
  await client.startThread({ baseInstructions: '只按给定资料输出 JSON。' });
  assert.equal(fixture.calls[0][2].baseInstructions, '只按给定资料输出 JSON。');
  for (const baseInstructions of ['', null, '\u0000', 'x'.repeat(2 * 1024 * 1024 + 1)]) {
    assert.throws(() => client.startThread({ baseInstructions }), /baseInstructions/);
  }
});

const readyResponses = ({
  account = { type: 'chatgpt', email: 'a@example.com', planType: 'pro' },
  omitAccount = false,
  requires = true,
  image = true
} = {}) => ({
  initialize: {
    userAgent: 'codex-cli/0.150.0',
    codexHome: 'C:\\Users\\tester\\.codex',
    platformFamily: 'windows',
    platformOs: 'windows'
  },
  'account/read': omitAccount
    ? { requiresOpenaiAuth: requires }
    : { account, requiresOpenaiAuth: requires },
  'model/list': { data: [{ id: 'gpt-5.6-sol' }], nextCursor: null },
  'modelProvider/capabilities/read': {
    namespaceTools: true,
    imageGeneration: image,
    webSearch: true
  },
  'account/login/start': {
    type: 'chatgpt',
    loginId: 'login-1',
    authUrl: 'https://auth.example.test/login'
  },
  'thread/start': { thread: { id: 'thread-1' } },
  'thread/read': { thread: { id: 'thread-1' } },
  'thread/archive': {},
  'thread/unarchive': { thread: { id: 'thread-1' } },
  'thread/name/set': {},
  'thread/metadata/update': { thread: { id: 'thread-1' } },
  'thread/list': { data: [], nextCursor: null },
  'turn/start': { turn: { id: 'turn-1' } },
  'turn/interrupt': {}
});

test('background instructions use thread/start and can start a turn without a user message', async () => {
  const fixture = createConnection(readyResponses());
  const client = createCodexAppServerClient({ connection: fixture.connection });
  const developerInstructions = 'Private queued payload\n\t图片提示词保持原样。';
  await client.startThread({ cwd: 'D:\\project', developerInstructions });
  await client.startTurn({ threadId: 'thread-1', input: [] });
  assert.deepEqual(fixture.calls, [
    ['request', 'thread/start', { cwd: 'D:\\project', developerInstructions }],
    ['request', 'turn/start', { threadId: 'thread-1', input: [] }]
  ]);
  for (const invalid of [null, 1, '', '  ', 'payload\u0000', 'x'.repeat(2 * 1024 * 1024 + 1)]) {
    assert.throws(() => client.startThread({ developerInstructions: invalid }), /developerInstructions/u);
  }
  assert.equal(fixture.calls.length, 2, 'invalid instructions must not reach the transport');
});

test('fixed App Server client wrappers negotiate stable capabilities and expose no raw request', async () => {
  const fixture = createConnection(readyResponses());
  const client = createCodexAppServerClient({ connection: fixture.connection });
  const probe = await probeCodexAppServer({
    client,
    expectedCodexHome: 'c:\\users\\tester\\.CODEX',
    platform: 'win32'
  });
  assert.equal(probe.state, 'ready');
  assert.equal(probe.authorization, 'connected');
  assert.deepEqual(probe.capabilities, {
    imageGeneration: true,
    threadLifecycle: true,
    account: true,
    model: true
  });
  assert.deepEqual(fixture.calls.slice(0, 5), [
    ['request', 'initialize', {
      clientInfo: { name: 'ka-asset-batch', title: 'KA Asset Batch', version: '1.3.0' },
      capabilities: { experimentalApi: false }
    }],
    ['notify', 'initialized', {}],
    ['request', 'account/read', { refreshToken: true }],
    ['request', 'model/list', {}],
    ['request', 'modelProvider/capabilities/read', {}]
  ]);
  assert.equal(Object.hasOwn(client, 'request'), false);

  await client.startThread({ cwd: 'D:\\project' });
  await client.readThread('thread-1', { includeTurns: true });
  await client.archiveThread('thread-1');
  await client.unarchiveThread('thread-1');
  await client.setThreadName('thread-1', '【请勿操作】项目 [f99d]｜普通出图｜PRP-006｜运行中');
  await client.setThreadName('thread-1', `【请勿操作】${'😀'.repeat(80)}｜运行中`);
  await client.updateThreadMetadata('thread-1', {
    gitInfo: { sha: 'abc123', branch: null, originUrl: 'https://example.test/repo' }
  });
  await client.listThreads({
    cursor: 'opaque-cursor',
    limit: 100,
    sourceKinds: ['appServer'],
    archived: false,
    cwd: ['D:\\managed', 'E:\\managed-secondary'],
    useStateDbOnly: true
  });
  await client.startTurn({ threadId: 'thread-1', input: [{ type: 'text', text: 'draw' }] });
  await client.interruptTurn('thread-1', 'turn-1');
  assert.deepEqual(fixture.calls.slice(-10), [
    ['request', 'thread/start', { cwd: 'D:\\project' }],
    ['request', 'thread/read', { threadId: 'thread-1', includeTurns: true }],
    ['request', 'thread/archive', { threadId: 'thread-1' }],
    ['request', 'thread/unarchive', { threadId: 'thread-1' }],
    ['request', 'thread/name/set', {
      threadId: 'thread-1',
      name: '【请勿操作】项目 [f99d]｜普通出图｜PRP-006｜运行中'
    }],
    ['request', 'thread/name/set', {
      threadId: 'thread-1',
      name: `【请勿操作】${'😀'.repeat(80)}｜运行中`
    }],
    ['request', 'thread/metadata/update', {
      threadId: 'thread-1',
      gitInfo: { sha: 'abc123', branch: null, originUrl: 'https://example.test/repo' }
    }],
    ['request', 'thread/list', {
      cursor: 'opaque-cursor', limit: 100, sourceKinds: ['appServer'], archived: false,
      cwd: ['D:\\managed', 'E:\\managed-secondary'], useStateDbOnly: true
    }],
    ['request', 'turn/start', { threadId: 'thread-1', input: [{ type: 'text', text: 'draw' }] }],
    ['request', 'turn/interrupt', { threadId: 'thread-1', turnId: 'turn-1' }]
  ]);
});

test('thread lifecycle wrappers reject unknown, unsafe, oversized, and noncloneable parameters', async () => {
  const fixture = createConnection(readyResponses());
  const client = createCodexAppServerClient({ connection: fixture.connection });

  assert.throws(() => client.setThreadName('thread-1', 'bad\nname'), TypeError);
  assert.throws(() => client.setThreadName('thread-1', 'x'.repeat(121)), TypeError);
  assert.throws(() => client.unarchiveThread('bad\u0000id'), TypeError);
  assert.throws(() => client.startThread({ model: 42 }), TypeError);
  assert.throws(() => client.startThread({ cwd: ['D:\\one'] }), TypeError);
  assert.throws(() => client.startThread(new Date()), TypeError);
  assert.throws(() => client.listThreads(new Map()), TypeError);
  assert.throws(() => client.readThread('thread-1', {
    includeTurns: false,
    unexpected: 'silently-ignored'
  }), TypeError);
  assert.throws(() => client.startTurn({
    threadId: 'thread-1',
    input: [{ type: 'text', text: 'draw' }],
    summary: 'auto'
  }), TypeError);
  assert.throws(() => client.startTurn({
    threadId: 'thread-1',
    input: [{ type: 'text', text: 'draw' }],
    outputSchema: { minimum: 1n }
  }), TypeError);
  assert.throws(() => client.listThreads({ limit: 101 }), TypeError);
  assert.throws(() => client.listThreads({ sourceKinds: ['appServer', 'appServer'] }), TypeError);
  assert.throws(() => client.listThreads({ unknown: true }), TypeError);
  assert.throws(() => client.listThreads({ cwd: ['D:\\one', () => {}] }), TypeError);
  assert.throws(() => client.updateThreadMetadata('thread-1', { isPinned: true }), TypeError);
  assert.throws(() => client.updateThreadMetadata('thread-1', {
    gitInfo: { sha: 'abc', unexpected: 'field' }
  }), TypeError);
  assert.throws(() => client.updateThreadMetadata('thread-1', {
    gitInfo: { sha: () => {} }
  }), TypeError);
  assert.throws(() => client.updateThreadMetadata('thread-1', {
    projectId: 'invented-protocol-field'
  }), TypeError);
  assert.throws(() => client.updateThreadMetadata('thread-1', {
    gitInfo: { sha: undefined }
  }), TypeError);
  assert.throws(() => client.updateThreadMetadata('thread-1', {
    gitInfo: undefined
  }), TypeError);
  assert.equal(fixture.calls.length, 0);

  await assert.rejects(
    client.setThreadPinned('thread-1', true),
    ({ code }) => code === 'CODEX_THREAD_PINNING_UNSUPPORTED'
  );
  assert.deepEqual(client.threadPinning, {
    supported: false,
    code: 'CODEX_THREAD_PINNING_UNSUPPORTED'
  });
  assert.equal(fixture.calls.length, 0);
});

test('client notification subscription validates exact filters and supports idempotent cleanup', () => {
  const fixture = createConnection(readyResponses());
  const client = createCodexAppServerClient({ connection: fixture.connection });
  const listener = () => {};
  const unsubscribe = client.subscribeNotifications({
    method: 'thread/archived', threadId: 'thread-1'
  }, listener);
  assert.deepEqual(fixture.subscriptions[0].filter, {
    method: 'thread/archived', threadId: 'thread-1'
  });
  assert.equal(fixture.subscriptions[0].listener, listener);
  assert.equal(unsubscribe(), true);
  assert.equal(unsubscribe(), false);
  assert.throws(() => client.subscribeNotifications({ wildcard: true }, listener), TypeError);
  assert.throws(() => client.subscribeNotifications({ method: 'bad\nmethod' }, listener), TypeError);
  assert.throws(() => client.subscribeNotifications({ method: undefined }, listener), TypeError);
  assert.throws(() => client.subscribeNotifications({ threadId: undefined }, listener), TypeError);
  assert.throws(() => client.subscribeNotifications(new Date(), listener), TypeError);
  assert.throws(() => client.subscribeNotifications(new Map(), listener), TypeError);
  assert.throws(() => client.subscribeNotifications({}, null), TypeError);
  assert.equal(fixture.subscriptions.length, 1);
});

test('fixed client calls preserve proven RPC failures and uncertain transport fence metadata', async () => {
  const uncertain = new CodexAppServerTransportError(
    'APP_SERVER_REQUEST_TIMEOUT',
    'turn outcome is unknown',
    {
      method: 'turn/start', requestId: 17, runtimeGeneration: 'a'.repeat(32),
      connectionEpoch: 9, outcomeUnknown: true
    }
  );
  const uncertainClient = createCodexAppServerClient({
    connection: createConnection({ 'turn/start': uncertain }).connection
  });
  await assert.rejects(
    uncertainClient.startTurn({ threadId: 'thread-1', input: [{ type: 'text', text: 'classify' }] }),
    (error) => error === uncertain
      && error.outcomeUnknown === true
      && error.method === 'turn/start'
      && error.requestId === 17
      && error.runtimeGeneration === 'a'.repeat(32)
      && error.connectionEpoch === 9
  );

  const proven = new CodexAppServerRpcError('turn rejected', {
    method: 'turn/start', requestId: 18, runtimeGeneration: 'b'.repeat(32),
    connectionEpoch: 10, rpcError: { code: -32000, message: 'turn rejected' }
  });
  const provenClient = createCodexAppServerClient({
    connection: createConnection({ 'turn/start': proven }).connection
  });
  await assert.rejects(
    provenClient.startTurn({ threadId: 'thread-1', input: [{ type: 'text', text: 'classify' }] }),
    (error) => error === proven
      && error.outcomeUnknown === false
      && error.code === 'APP_SERVER_RPC_ERROR'
      && error.requestId === 18
  );
});

test('probe short-circuits only required OpenAI login and accepts an omitted account field', async () => {
  const loginFixture = createConnection(readyResponses({ omitAccount: true, requires: true }));
  const loginClient = createCodexAppServerClient({ connection: loginFixture.connection });
  const loginProbe = await probeCodexAppServer({
    client: loginClient,
    expectedCodexHome: 'C:\\Users\\tester\\.codex',
    platform: 'win32'
  });
  assert.equal(loginProbe.state, 'login_required');
  assert.equal(loginProbe.authorization, 'login_required');
  assert.deepEqual(loginFixture.calls.map((call) => call[1]), [
    'initialize', 'initialized', 'account/read'
  ]);

  const providerFixture = createConnection(readyResponses({ omitAccount: true, requires: false }));
  const providerProbe = await probeCodexAppServer({
    client: createCodexAppServerClient({ connection: providerFixture.connection }),
    expectedCodexHome: 'C:\\Users\\tester\\.codex',
    platform: 'win32'
  });
  assert.equal(providerProbe.state, 'ready');
  assert.equal(providerProbe.authorization, 'not_required');
  assert.equal(providerProbe.account, null);
  assert.deepEqual(providerFixture.calls.map((call) => call[1]), [
    'initialize', 'initialized', 'account/read', 'model/list', 'modelProvider/capabilities/read'
  ]);
});

test('probe refreshes the account and exposes a proven refresh rejection as login required', async () => {
  const rejected = new CodexAppServerRpcError('authentication refresh rejected', {
    method: 'account/read', requestId: 7, runtimeGeneration: 'a'.repeat(32),
    connectionEpoch: 1, rpcError: { code: -32000, message: 'authentication refresh rejected' }
  });
  const fixture = createConnection({
    ...readyResponses(),
    'account/read': ({ refreshToken }) => {
      if (refreshToken) throw rejected;
      return readyResponses()['account/read'];
    }
  });
  const probe = await probeCodexAppServer({
    client: createCodexAppServerClient({ connection: fixture.connection }),
    expectedCodexHome: 'C:\\Users\\tester\\.codex', platform: 'win32'
  });

  assert.equal(probe.state, 'login_required');
  assert.equal(probe.authorization, 'login_required');
  assert.deepEqual(fixture.calls.at(-1), ['request', 'account/read', { refreshToken: true }]);
});

test('probe distinguishes ImageGen unavailability and handshake identity failures', async () => {
  const noImage = createConnection(readyResponses({ image: false }));
  const noImageProbe = await probeCodexAppServer({
    client: createCodexAppServerClient({ connection: noImage.connection }),
    expectedCodexHome: 'C:\\Users\\tester\\.codex',
    platform: 'win32'
  });
  assert.equal(noImageProbe.state, 'blocked');
  assert.equal(noImageProbe.authorization, 'connected');
  assert.equal(noImageProbe.blockingCode, 'CODEX_IMAGEGEN_UNAVAILABLE');

  const wrongHome = createConnection(readyResponses());
  const wrongHomeProbe = await probeCodexAppServer({
    client: createCodexAppServerClient({ connection: wrongHome.connection }),
    expectedCodexHome: 'C:\\Users\\other\\.codex',
    platform: 'win32'
  });
  assert.equal(wrongHomeProbe.state, 'blocked');
  assert.equal(wrongHomeProbe.authorization, 'unknown');
  assert.equal(wrongHomeProbe.blockingCode, 'CODEX_APP_SERVER_HANDSHAKE_FAILED');
  assert.deepEqual(wrongHome.calls.map((call) => call[1]), ['initialize', 'initialized']);
});

test('native episode sessions can enable agents, resume their parent, and query only its descendants', async () => {
  const fixture = createConnection({ ...readyResponses(), 'thread/resume': { thread: { id: 'parent' } } });
  const client = createCodexAppServerClient({ connection: fixture.connection, experimentalApi: true });
  await client.initialize();
  await client.startThread({ cwd: 'D:\\project', approvalPolicy: 'never', sandbox: 'read-only',
    config: { agents: { enabled: true, max_concurrent_threads_per_session: 4 }, features: { multi_agent: true } } });
  await client.resumeThread('parent');
  await client.listThreads({ ancestorThreadId: 'parent', limit: 20 });
  assert.deepEqual(fixture.calls[0][2].capabilities, { experimentalApi: true });
  assert.equal(fixture.calls.find((call) => call[1] === 'thread/start')[2].config.agents.max_concurrent_threads_per_session, 4);
  assert.deepEqual(fixture.calls.find((call) => call[1] === 'thread/resume')[2], { threadId: 'parent' });
  assert.deepEqual(fixture.calls.find((call) => call[1] === 'thread/list')[2], { ancestorThreadId: 'parent', limit: 20 });
  assert.throws(() => client.listThreads({ parentThreadId: 'p', ancestorThreadId: 'p' }), /combine|组合/u);
});
