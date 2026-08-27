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
    close: () => { connection.closed = true; },
    bindRuntimeGeneration: (next) => { generation = next; }
  };
  return { connection, calls, get generation() { return generation; } };
};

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
  'turn/start': { turn: { id: 'turn-1' } },
  'turn/interrupt': {}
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
    ['request', 'account/read', { refreshToken: false }],
    ['request', 'model/list', {}],
    ['request', 'modelProvider/capabilities/read', {}]
  ]);
  assert.equal(Object.hasOwn(client, 'request'), false);

  await client.startThread({ cwd: 'D:\\project' });
  await client.readThread('thread-1', { includeTurns: true });
  await client.archiveThread('thread-1');
  await client.startTurn({ threadId: 'thread-1', input: [{ type: 'text', text: 'draw' }] });
  await client.interruptTurn('thread-1', 'turn-1');
  assert.deepEqual(fixture.calls.slice(-5), [
    ['request', 'thread/start', { cwd: 'D:\\project' }],
    ['request', 'thread/read', { threadId: 'thread-1', includeTurns: true }],
    ['request', 'thread/archive', { threadId: 'thread-1' }],
    ['request', 'turn/start', { threadId: 'thread-1', input: [{ type: 'text', text: 'draw' }] }],
    ['request', 'turn/interrupt', { threadId: 'thread-1', turnId: 'turn-1' }]
  ]);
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
