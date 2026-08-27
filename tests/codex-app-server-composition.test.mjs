import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';

import { createApplicationServer } from '../src/server/server.mjs';
import { createServerServices } from '../src/server/server-services.mjs';
import { createManagedCodexThreadStartCoordinator } from '../src/server/managed-codex-thread-lifecycle.mjs';

const STATUS = Object.freeze({
  version: 2,
  state: 'ready',
  authorization: 'connected',
  checkedAt: '2026-08-27T00:00:00.000Z',
  message: 'Codex App Server 已连接',
  runtimeGeneration: 'a'.repeat(32),
  cli: Object.freeze({ path: 'redacted-by-route-test', version: '0.150.0', sha256: 'b'.repeat(64) }),
  codexHome: 'redacted-by-route-test',
  capabilities: Object.freeze({
    imageGeneration: true,
    threadLifecycle: true,
    account: true,
    model: true
  }),
  blockingCode: null
});

const closeServer = async (server) => {
  await server.shutdownTasks?.();
  if (server.listening) {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
};

test('application composition prewarms and closes one injected App Server manager', async () => {
  const calls = [];
  const managedCodexWorkspace = {
    workspaceRoot: 'C:\\Users\\tester\\AppData\\Local\\KA Asset Batch\\KA后台任务-请勿操作',
    prepare: async () => { calls.push('prepare-workspace'); }
  };
  const manager = {
    start: async () => { calls.push('start'); return STATUS; },
    close: async () => { calls.push('close'); },
    getStatus: async () => STATUS,
    startLogin: async () => ({
      started: false,
      alreadyConnected: true,
      loginInProgress: false,
      loginId: null,
      authUrl: null
    }),
    refreshCandidates: async () => STATUS
  };
  const server = createApplicationServer({
    softwareMode: false,
    installationRoot: process.cwd(),
    managedCodexWorkspace,
    codexAppServerManager: manager
  });
  try {
    const prewarm = await server.prewarmServices();
    assert.equal(prewarm.length, 3);
    assert.deepEqual(calls, ['prepare-workspace', 'start']);
  } finally {
    await closeServer(server);
  }
  assert.deepEqual(calls, ['prepare-workspace', 'start', 'close']);
});

test('desktop composition rejects relative managed state roots and incomplete workspace injections', () => {
  assert.throws(() => createApplicationServer({
    softwareMode: false,
    installationRoot: process.cwd(),
    desktopMode: true,
    capabilityToken: 'desktop-capability-'.padEnd(64, 'd'),
    managedCodexApplicationStateRoot: 'relative-app-state'
  }), /applicationStateRoot/u);
  assert.throws(() => createApplicationServer({
    softwareMode: false,
    installationRoot: process.cwd(),
    managedCodexWorkspace: { workspaceRoot: process.cwd() }
  }), /managedCodexWorkspace/u);
  assert.throws(() => createServerServices({
    softwareMode: false,
    installationRoot: process.cwd(),
    managedCodexThreadStartCoordinator: {}
  }), /requires managedCodexWorkspace/u);
  assert.throws(() => createServerServices({
    softwareMode: false,
    installationRoot: process.cwd(),
    managedCodexWorkspace: {
      workspaceRoot: 'C:\\Users\\tester\\AppData\\Local\\KA Asset Batch\\KA后台任务-请勿操作',
      prepare: async () => {}
    },
    managedCodexThreadStartCoordinator: {}
  }), /invalid contract/u);
});

test('one service composition owns one thread-start coordinator across client epochs', () => {
  const managedCodexWorkspace = {
    workspaceRoot: 'C:\\Users\\tester\\AppData\\Local\\KA Asset Batch\\KA后台任务-请勿操作',
    prepare: async () => {}
  };
  const coordinator = createManagedCodexThreadStartCoordinator();
  const services = createServerServices({
    softwareMode: false,
    installationRoot: process.cwd(),
    managedCodexWorkspace,
    managedCodexThreadStartCoordinator: coordinator
  });
  assert.strictEqual(services.managedCodexThreadStartCoordinator, coordinator);
});

test('native desktop refresh is token-gated and never returns candidate identities', async () => {
  const capabilityToken = 'desktop-capability-'.padEnd(64, 'd');
  const nativeCapabilityToken = 'native-capability-'.padEnd(64, 'n');
  const calls = [];
  const manager = {
    start: async () => STATUS,
    close: async () => {},
    getStatus: async () => STATUS,
    startLogin: async () => ({ started: false, alreadyConnected: true, loginInProgress: false, loginId: null, authUrl: null }),
    refreshCandidates: async (encoded) => {
      calls.push(encoded);
      return { ...STATUS, state: 'runtime_switch_pending' };
    }
  };
  const server = createApplicationServer({
    softwareMode: false,
    desktopMode: true,
    capabilityToken,
    nativeCapabilityToken,
    installationRoot: process.cwd(),
    codexAppServerManager: manager
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const request = (nativeToken) => fetch(`${origin}/desktop/codex-agent/runtime-candidates`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin,
      'x-ka-desktop-token': capabilityToken,
      ...(nativeToken ? { 'x-ka-native-token': nativeToken } : {})
    },
    body: JSON.stringify({ manifestBase64: 'eyJ2ZXJzaW9uIjoxfQ==' })
  });
  try {
    const rejected = await request(null);
    assert.equal(rejected.status, 401);
    assert.equal(calls.length, 0);

    const accepted = await request(nativeCapabilityToken);
    assert.equal(accepted.status, 200);
    assert.deepEqual(await accepted.json(), {
      ok: true,
      data: { refreshed: true, state: 'runtime_switch_pending' }
    });
    assert.deepEqual(calls, ['eyJ2ZXJzaW9uIjoxfQ==']);
  } finally {
    await closeServer(server);
  }
});

test('browser and prototype composition cannot invoke the native runtime refresh path', async () => {
  const server = createApplicationServer({ softwareMode: false, installationRoot: process.cwd() });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/desktop/codex-agent/runtime-candidates`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }
    );
    assert.equal(response.status, 405);
    assert.equal((await response.json()).error.code, 'METHOD_NOT_ALLOWED');
  } finally {
    await closeServer(server);
  }
});
