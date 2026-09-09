import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import {
  AppServerManagerError,
  createCodexAppServerManager
} from '../src/server/codex-app-server-manager.mjs';
import { normalizeChatGptLoginResponse } from '../src/server/codex-app-server/manager-policy.mjs';

const HOME = 'C:\\Users\\tester\\.codex';
const ROOT = 'C:\\Users\\tester\\AppData\\Local\\OpenAI\\Codex\\bin';

const candidate = (name, source, version, character) => Object.freeze({
  path: `${ROOT}\\${name === 'top' ? '' : `${name}\\`}codex.exe`,
  source,
  running: source === 'running-desktop',
  version,
  sha256: character.repeat(64)
});

const manifest = (...candidates) => Object.freeze({
  version: 1,
  allowedRoot: ROOT,
  codexHome: HOME,
  candidates: Object.freeze(candidates),
  rejected: Object.freeze([])
});

const manifestAtHome = (codexHome, ...candidates) => Object.freeze({
  ...manifest(...candidates),
  codexHome
});

test('ChatGPT login responses are exact and bounded before reaching the UI', () => {
  assert.deepEqual(normalizeChatGptLoginResponse({
    type: 'chatgpt', loginId: 'login-1', authUrl: 'https://chatgpt.com/auth'
  }), { loginId: 'login-1', authUrl: 'https://chatgpt.com/auth' });
  assert.equal(normalizeChatGptLoginResponse({
    type: 'chatgpt', loginId: 'login-1', authUrl: 'https://chatgpt.com/auth', extra: true
  }), null);
  assert.equal(normalizeChatGptLoginResponse({
    type: 'chatgpt', loginId: 'x'.repeat(257), authUrl: 'https://chatgpt.com/auth'
  }), null);
});

class FakeConnection extends EventEmitter {
  constructor(child, {
    requiresLogin = false,
    imageGeneration = true,
    closeAfterCapabilities = false,
    codexHome = HOME,
    loginId = 'login-1',
    authUrl = 'https://auth.example.test',
    providerRequiresOpenaiAuth = true,
    accountProvider = () => ({ type: 'chatgpt', email: 'private@example.com', planType: 'pro' })
  } = {}) {
    super();
    this.child = child;
    this.requiresLogin = requiresLogin;
    this.imageGeneration = imageGeneration;
    this.closeAfterCapabilities = closeAfterCapabilities;
    this.codexHome = codexHome;
    this.loginId = loginId;
    this.authUrl = authUrl;
    this.providerRequiresOpenaiAuth = providerRequiresOpenaiAuth;
    this.accountProvider = accountProvider;
    this.closed = false;
    this.calls = [];
    this.runtimeGeneration = null;
  }

  async request(method, params) {
    this.calls.push(['request', method, params]);
    if (method === 'initialize') {
      return {
        userAgent: 'codex-cli/test', codexHome: this.codexHome,
        platformFamily: 'windows', platformOs: 'windows'
      };
    }
    if (method === 'account/read') {
      return this.requiresLogin
        ? { requiresOpenaiAuth: true }
        : {
            account: this.accountProvider(),
            requiresOpenaiAuth: this.providerRequiresOpenaiAuth
          };
    }
    if (method === 'model/list') return { data: [{ id: 'gpt-5.6-sol' }], nextCursor: null };
    if (method === 'modelProvider/capabilities/read') {
      const response = { namespaceTools: true, imageGeneration: this.imageGeneration, webSearch: true };
      if (this.closeAfterCapabilities) this.crash();
      return response;
    }
    if (method === 'account/login/start') {
      return { type: 'chatgpt', loginId: this.loginId, authUrl: this.authUrl };
    }
    throw new Error(`unexpected request ${method}`);
  }

  async notify(method, params) {
    this.calls.push(['notify', method, params]);
  }

  bindRuntimeGeneration(value) {
    if (this.runtimeGeneration !== null && this.runtimeGeneration !== value) {
      throw new Error('generation already bound');
    }
    this.runtimeGeneration = value;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', null);
  }

  crash() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', new Error('crash'));
  }
}

const createHarness = ({
  manifests,
  activityOracle = () => false,
  connectionOptions = () => ({}),
  restartDelaysMs = [1, 2, 5, 10, 30],
  probeServer,
  generationResolver = ({ cliSha256 }) => cliSha256[0].repeat(32),
  verifyManifestImpl = async (value) => value,
  runtimeHome = null,
  timers = null
}) => {
  const spawns = [];
  const connections = [];
  const verifies = [];
  const children = [];
  const spawnImpl = (executable, args, options) => {
    const child = new EventEmitter();
    child.executable = executable;
    child.options = options;
    child.kills = [];
    child.kill = (signal) => { child.kills.push(signal); return true; };
    spawns.push({ executable, args, options });
    children.push(child);
    return child;
  };
  const manager = createCodexAppServerManager({
    softwareRoot: 'D:\\software',
    environment: {
      LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local',
      USERPROFILE: 'C:\\Users\\tester',
      PATH: 'C:\\Windows',
      NODE_PATH: 'must-not-pass',
      KA_DESKTOP_TOKEN: 'must-not-pass',
      KA_DESKTOP_NATIVE_TOKEN: 'must-not-pass',
      ...(runtimeHome ? { KA_DESKTOP_CODEX_HOME: runtimeHome } : {})
    },
    candidateManifestBase64: 'first',
    spawnImpl,
    createConnection: ({ child }) => {
      const connection = new FakeConnection(child, {
        codexHome: child.options.env.CODEX_HOME,
        ...connectionOptions(child, connections.length)
      });
      connections.push(connection);
      return connection;
    },
    decodeManifest: (key) => manifests[key],
    verifyManifest: async (value, options) => {
      verifies.push(value.candidates.map(({ path }) => path));
      return verifyManifestImpl(value, options);
    },
    generationStore: {
      resolve: async (identity) => generationResolver(identity)
    },
    activityOracle,
    restartDelaysMs,
    setTimer: timers ? (callback, delay) => {
      const timer = { callback, delay, cleared: false };
      timers.push(timer);
      return timer;
    } : setTimeout,
    clearTimer: timers ? (timer) => { timer.cleared = true; } : clearTimeout,
    platform: 'win32',
    now: (() => {
      let tick = 0;
      return () => new Date(1_800_000_000_000 + tick++);
    })(),
    ...(probeServer ? { probeServer } : {})
  });
  return { manager, spawns, connections, children, verifies };
};

const flush = async () => {
  for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setImmediate(resolve));
};

test('runtime refresh keeps App Server in its app-owned home instead of the discovered desktop home', async t => {
  const first = candidate('aaaaaaaaaaaaaaaa', 'running-desktop', '0.150.0', 'a');
  const next = candidate('bbbbbbbbbbbbbbbb', 'running-desktop', '0.151.0', 'b');
  const runtimeHome = 'C:\\Users\\tester\\AppData\\Local\\KA Asset Batch\\codex';
  const harness = createHarness({ runtimeHome, manifests: { first: manifest(first), next: manifest(next) } });
  t.after(() => harness.manager.close());
  assert.equal((await harness.manager.start()).codexHome, runtimeHome);
  assert.equal((await harness.manager.refreshCandidates('next')).codexHome, runtimeHome);
  assert.equal(harness.spawns.length, 2);
  for (const spawn of harness.spawns) assert.equal(spawn.options.env.CODEX_HOME, runtimeHome);
  const identity = await harness.manager.withAccountScopedClientAdmission((client, value) => value);
  assert.equal(identity.codexHome, runtimeHome);
});

test('manager close aborts manifest verification and waits for its cleanup path', async () => {
  const runtime = candidate('abababababababab', 'running-desktop', '0.150.0', 'a');
  const entered = Promise.withResolvers();
  const releaseCleanup = Promise.withResolvers();
  let verificationSignal = null;
  const harness = createHarness({
    manifests: { first: manifest(runtime) },
    verifyManifestImpl: async (value, { signal }) => {
      verificationSignal = signal;
      entered.resolve();
      await releaseCleanup.promise;
      return value;
    }
  });

  const starting = harness.manager.start();
  await entered.promise;
  const closing = harness.manager.close();
  assert.equal(verificationSignal.aborted, true);
  releaseCleanup.resolve();
  await closing;
  const status = await starting;
  assert.equal(status.state, 'unavailable');
  assert.equal(harness.spawns.length, 0);
});

test('manager shares concurrent start, spawns direct stdio App Server and publishes exact v2 status', async (context) => {
  const runtime = candidate('aaaaaaaaaaaaaaaa', 'running-desktop', '0.150.0', 'a');
  const gate = Promise.withResolvers();
  const harness = createHarness({
    manifests: { first: manifest(runtime) },
    probeServer: async ({ client, expectedCodexHome, platform }) => {
      await gate.promise;
      const { probeCodexAppServer } = await import('../src/server/codex-app-server/capability-probe.mjs');
      return probeCodexAppServer({ client, expectedCodexHome, platform });
    }
  });
  context.after(() => harness.manager.close());
  const first = harness.manager.start();
  const concurrent = harness.manager.start();
  assert.equal(first, concurrent);
  gate.resolve();
  const status = await first;
  assert.deepEqual(Object.keys(status), [
    'version', 'state', 'authorization', 'checkedAt', 'message', 'runtimeGeneration',
    'cli', 'codexHome', 'capabilities', 'blockingCode'
  ]);
  assert.equal(status.version, 2);
  assert.equal(status.state, 'ready');
  assert.equal(status.authorization, 'connected');
  assert.equal(status.runtimeGeneration, 'a'.repeat(32));
  assert.deepEqual(status.cli, {
    path: runtime.path, version: runtime.version, sha256: runtime.sha256
  });
  assert.deepEqual(status.capabilities, {
    imageGeneration: true, threadLifecycle: true, account: true, model: true
  });
  assert.equal(await harness.manager.withClientAdmission((client) => client.initialized), true);
  const accountAdmission = await harness.manager.withAccountScopedClientAdmission(
    (client, identity) => ({ initialized: client.initialized, identity })
  );
  assert.equal(accountAdmission.initialized, true);
  assert.deepEqual(Object.keys(accountAdmission.identity), [
    'runtimeGeneration', 'accountIdentityHash', 'cliVersion', 'cliSha256', 'codexHome'
  ]);
  assert.equal(accountAdmission.identity.runtimeGeneration, 'a'.repeat(32));
  assert.match(accountAdmission.identity.accountIdentityHash, /^[0-9a-f]{64}$/u);
  assert.equal(accountAdmission.identity.codexHome, HOME);
  assert.equal(accountAdmission.identity.cliVersion, runtime.version);
  assert.equal(accountAdmission.identity.cliSha256, runtime.sha256);
  assert.equal(JSON.stringify(accountAdmission.identity).includes('private@example.com'), false);
  assert.equal(harness.spawns.length, 1);
  assert.deepEqual(harness.spawns[0].args, ['app-server', '--listen', 'stdio://']);
  assert.equal(harness.spawns[0].options.shell, false);
  assert.equal(harness.spawns[0].options.windowsHide, true);
  assert.equal(harness.spawns[0].options.detached, false);
  assert.deepEqual(harness.spawns[0].options.stdio, ['pipe', 'pipe', 'pipe']);
  assert.equal(harness.spawns[0].options.env.CODEX_HOME, HOME);
  for (const key of ['NODE_PATH', 'KA_DESKTOP_TOKEN', 'KA_DESKTOP_NATIVE_TOKEN']) {
    assert.equal(Object.hasOwn(harness.spawns[0].options.env, key), false);
  }
  assert.deepEqual(harness.verifies, [[runtime.path], [runtime.path]]);
});

test('account-scoped admission fails closed when account/read cannot identify an account', async () => {
  const runtime = candidate('acacacacacacacac', 'running-desktop', '0.150.0', 'a');
  const harness = createHarness({
    manifests: { first: manifest(runtime) },
    connectionOptions: () => ({
      providerRequiresOpenaiAuth: false,
      accountProvider: () => null
    })
  });
  await harness.manager.start();
  assert.equal(await harness.manager.withClientAdmission((client) => client.initialized), true);
  await assert.rejects(
    harness.manager.withAccountScopedClientAdmission(() => 'must-not-run'),
    ({ code }) => code === 'CODEX_ACCOUNT_IDENTITY_UNAVAILABLE'
  );
  await harness.manager.close();
});

test('status and candidate refresh lazily start the manager before delayed prewarm', async () => {
  const firstRuntime = candidate('0101010101010101', 'running-desktop', '0.150.0', '1');
  const nextRuntime = candidate('0202020202020202', 'running-desktop', '0.151.0', '2');
  const statusHarness = createHarness({ manifests: { first: manifest(firstRuntime) } });
  const [status, prewarm] = await Promise.all([
    statusHarness.manager.getStatus(),
    statusHarness.manager.start()
  ]);
  assert.equal(status.state, 'ready');
  assert.equal(prewarm.runtimeGeneration, status.runtimeGeneration);
  assert.equal(statusHarness.spawns.length, 1);
  await statusHarness.manager.close();

  const refreshHarness = createHarness({
    manifests: { first: manifest(firstRuntime), next: manifest(nextRuntime) }
  });
  const refreshed = await refreshHarness.manager.refreshCandidates('next');
  assert.equal(refreshed.state, 'ready');
  assert.equal(refreshed.cli.path, nextRuntime.path);
  assert.equal(refreshHarness.spawns.length, 1);
  await refreshHarness.manager.close();
});

test('verified candidates are tried in manifest order until one passes the complete handshake', async () => {
  const updated = candidate('bbbbbbbbbbbbbbbb', 'hash-directory', '0.151.0', 'b');
  const legacy = candidate('top', 'top-level', '0.130.0', 'c');
  let probes = 0;
  const harness = createHarness({
    manifests: { first: manifest(updated, legacy) },
    probeServer: async (options) => {
      probes += 1;
      if (probes === 1) return {
        state: 'blocked', authorization: 'unknown', message: 'handshake failed',
        blockingCode: 'CODEX_APP_SERVER_HANDSHAKE_FAILED', codexHome: HOME,
        capabilities: { imageGeneration: false, threadLifecycle: false, account: false, model: false },
        providerCapabilities: null, account: null
      };
      const { probeCodexAppServer } = await import('../src/server/codex-app-server/capability-probe.mjs');
      return probeCodexAppServer(options);
    }
  });
  const status = await harness.manager.start();
  assert.equal(status.state, 'ready');
  assert.equal(status.cli.path, legacy.path);
  assert.equal(harness.spawns.length, 2);
  assert.equal(harness.spawns[0].executable, updated.path);
  assert.equal(harness.spawns[1].executable, legacy.path);
  await harness.manager.close();
});

test('a higher-priority candidate that passes the handshake fences lower candidates', async () => {
  const updated = candidate('b1b1b1b1b1b1b1b1', 'hash-directory', '0.151.0', 'b');
  const legacy = candidate('top', 'top-level', '0.130.0', 'c');
  const harness = createHarness({ manifests: { first: manifest(updated, legacy) } });
  const status = await harness.manager.start();
  assert.equal(status.state, 'ready');
  assert.equal(status.cli.path, updated.path);
  assert.deepEqual(harness.spawns.map(({ executable }) => executable), [updated.path]);
  await harness.manager.close();
});

test('a process that closes at the end of capability probing is never published ready', async () => {
  const runtime = candidate('bcbcbcbcbcbcbcbc', 'running-desktop', '0.150.0', 'b');
  const harness = createHarness({
    manifests: { first: manifest(runtime) },
    connectionOptions: () => ({ closeAfterCapabilities: true })
  });
  const status = await harness.manager.start();
  assert.equal(status.state, 'blocked');
  assert.equal(status.blockingCode, 'CODEX_APP_SERVER_HANDSHAKE_FAILED');
  await assert.rejects(harness.manager.withClientAdmission(() => {}), AppServerManagerError);
  await harness.manager.close();
});

test('an exact empty discovery manifest keeps the sidecar available with a not-found status', async () => {
  const harness = createHarness({ manifests: { first: manifest() } });
  const status = await harness.manager.start();
  assert.equal(status.state, 'unavailable');
  assert.equal(status.blockingCode, 'CODEX_DESKTOP_NOT_FOUND');
  assert.equal(status.cli, null);
  assert.equal(harness.spawns.length, 0);
  await harness.manager.close();
});

test('login_required is retained, starts one ChatGPT login and returns a fixed login DTO', async () => {
  const runtime = candidate('cccccccccccccccc', 'running-desktop', '0.150.0', 'c');
  const harness = createHarness({
    manifests: { first: manifest(runtime) },
    connectionOptions: () => ({ requiresLogin: true })
  });
  const status = await harness.manager.start();
  assert.equal(status.state, 'login_required');
  assert.equal(status.authorization, 'login_required');
  assert.equal(status.runtimeGeneration, null);
  await assert.rejects(harness.manager.withClientAdmission(() => {}), AppServerManagerError);
  const [login, concurrentLogin] = await Promise.all([
    harness.manager.startLogin(),
    harness.manager.startLogin()
  ]);
  assert.deepEqual(login, {
    started: true,
    alreadyConnected: false,
    loginInProgress: true,
    loginId: 'login-1',
    authUrl: 'https://auth.example.test'
  });
  assert.deepEqual(concurrentLogin, login);
  assert.deepEqual(await harness.manager.startLogin(), {
    started: false,
    alreadyConnected: false,
    loginInProgress: true,
    loginId: 'login-1',
    authUrl: 'https://auth.example.test'
  });
  assert.equal(harness.connections[0].calls.filter((call) => call[1] === 'account/login/start').length, 1);
  harness.connections[0].requiresLogin = false;
  harness.connections[0].emit('notification', {
    method: 'account/login/completed',
    params: { loginId: 'stale-login', success: true }
  });
  await flush();
  assert.equal((await harness.manager.getStatus()).state, 'login_required');
  harness.connections[0].emit('notification', {
    method: 'account/login/completed',
    params: { loginId: 'login-1', success: true }
  });
  await flush();
  assert.equal((await harness.manager.getStatus()).state, 'ready');
  await harness.manager.close();
});

test('rediscovery of the same runtime reprobes externally repaired authentication without spawning', async () => {
  const runtime = candidate('c1c1c1c1c1c1c1c1', 'running-desktop', '0.150.0', 'c');
  const harness = createHarness({
    manifests: { first: manifest(runtime) },
    connectionOptions: () => ({ requiresLogin: true })
  });
  assert.equal((await harness.manager.start()).state, 'login_required');
  harness.connections[0].requiresLogin = false;
  const repaired = await harness.manager.refreshCandidates('first');
  assert.equal(repaired.state, 'ready');
  assert.equal(repaired.cli.path, runtime.path);
  assert.equal(harness.spawns.length, 1);
  await harness.manager.close();
});

test('a login completion notification racing manager close cannot create an unhandled rejection', async () => {
  const runtime = candidate('c0c0c0c0c0c0c0c0', 'running-desktop', '0.150.0', 'c');
  const harness = createHarness({
    manifests: { first: manifest(runtime) },
    connectionOptions: () => ({ requiresLogin: true })
  });
  await harness.manager.start();
  await harness.manager.startLogin();
  harness.connections[0].requiresLogin = false;
  harness.connections[0].emit('notification', {
    method: 'account/login/completed',
    params: { loginId: 'login-1', success: true }
  });
  await harness.manager.close();
  await flush();
  assert.equal(harness.connections[0].closed, true);
});

test('a runtime replacement retires the old session login attempt', async () => {
  const firstRuntime = candidate('c5c5c5c5c5c5c5c5', 'running-desktop', '0.150.0', 'c');
  const nextRuntime = candidate('d5d5d5d5d5d5d5d5', 'running-desktop', '0.151.0', 'd');
  const harness = createHarness({
    manifests: { first: manifest(firstRuntime), next: manifest(nextRuntime) },
    connectionOptions: (_child, index) => ({
      requiresLogin: true,
      loginId: `login-${index + 1}`,
      authUrl: `https://auth.example.test/${index + 1}`
    })
  });
  await harness.manager.start();
  assert.equal((await harness.manager.startLogin()).loginId, 'login-1');
  const switched = await harness.manager.refreshCandidates('next');
  assert.equal(switched.state, 'login_required');
  const replacementLogin = await harness.manager.startLogin();
  assert.deepEqual(replacementLogin, {
    started: true,
    alreadyConnected: false,
    loginInProgress: true,
    loginId: 'login-2',
    authUrl: 'https://auth.example.test/2'
  });
  assert.equal(harness.connections[0].calls.filter((call) => call[1] === 'account/login/start').length, 1);
  assert.equal(harness.connections[1].calls.filter((call) => call[1] === 'account/login/start').length, 1);
  await harness.manager.close();
});

test('the same CLI under a different CODEX_HOME is a fenced runtime identity switch', async () => {
  const runtime = candidate('c2c2c2c2c2c2c2c2', 'running-desktop', '0.150.0', 'c');
  const alternateHome = 'C:\\Users\\tester\\alternate-codex-home';
  const harness = createHarness({
    manifests: {
      first: manifest(runtime),
      alternate: manifestAtHome(alternateHome, runtime)
    },
    generationResolver: ({ codexHome }) => (
      codexHome === alternateHome ? '2'.repeat(32) : '1'.repeat(32)
    )
  });
  assert.equal((await harness.manager.start()).runtimeGeneration, '1'.repeat(32));
  const switched = await harness.manager.refreshCandidates('alternate');
  assert.equal(switched.state, 'ready');
  assert.equal(switched.codexHome, alternateHome);
  assert.equal(switched.runtimeGeneration, '2'.repeat(32));
  assert.equal(harness.connections[0].closed, true);
  assert.equal(harness.spawns.length, 2);
  assert.equal(harness.spawns[1].options.env.CODEX_HOME, alternateHome);
  await harness.manager.close();
});

test('candidate refresh validation and application preserve invocation order under concurrency', async () => {
  const firstRuntime = candidate('c3c3c3c3c3c3c3c3', 'running-desktop', '0.150.0', 'c');
  const runtimeA = candidate('a3a3a3a3a3a3a3a3', 'running-desktop', '0.151.0', 'a');
  const runtimeB = candidate('b3b3b3b3b3b3b3b3', 'running-desktop', '0.152.0', 'b');
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const manifestA = manifest(runtimeA);
  const harness = createHarness({
    manifests: { first: manifest(firstRuntime), a: manifestA, b: manifest(runtimeB) },
    verifyManifestImpl: async (value) => {
      if (value === manifestA) {
        entered.resolve();
        await release.promise;
      }
      return value;
    }
  });
  await harness.manager.start();
  const refreshA = harness.manager.refreshCandidates('a');
  await entered.promise;
  let refreshBCompleted = false;
  const refreshB = harness.manager.refreshCandidates('b').then((value) => {
    refreshBCompleted = true;
    return value;
  });
  await flush();
  assert.equal(refreshBCompleted, false);
  release.resolve();
  await refreshA;
  const final = await refreshB;
  assert.equal(final.state, 'ready');
  assert.equal(final.cli.path, runtimeB.path);
  assert.equal((await harness.manager.getStatus()).cli.path, runtimeB.path);
  assert.equal(await harness.manager.withClientAdmission((client) => client.initialized), true);
  assert.deepEqual(harness.spawns.map(({ executable }) => executable), [
    firstRuntime.path, runtimeA.path, runtimeB.path
  ]);
  await harness.manager.close();
});

test('runtime switch closes new client admission before activity is rechecked', async () => {
  const firstRuntime = candidate('c4c4c4c4c4c4c4c4', 'running-desktop', '0.150.0', 'c');
  const nextRuntime = candidate('d4d4d4d4d4d4d4d4', 'running-desktop', '0.151.0', 'd');
  const operationEntered = Promise.withResolvers();
  const releaseOperation = Promise.withResolvers();
  const harness = createHarness({
    manifests: { first: manifest(firstRuntime), next: manifest(nextRuntime) }
  });
  await harness.manager.start();
  const admitted = harness.manager.withClientAdmission(async (client, identity) => {
    assert.equal(client.initialized, true);
    assert.equal(identity.runtimeGeneration, 'c'.repeat(32));
    operationEntered.resolve();
    await releaseOperation.promise;
    return 'completed-on-old-runtime';
  });
  await operationEntered.promise;
  const pending = await harness.manager.refreshCandidates('next');
  assert.equal(pending.state, 'runtime_switch_pending');
  await assert.rejects(
    harness.manager.withClientAdmission(() => {}),
    ({ code }) => code === 'CODEX_RUNTIME_SWITCH_PENDING'
  );
  releaseOperation.resolve();
  assert.equal(await admitted, 'completed-on-old-runtime');
  await flush();
  const switched = await harness.manager.start();
  assert.equal(switched.state, 'ready');
  assert.equal(switched.cli.path, nextRuntime.path);
  assert.equal(await harness.manager.withClientAdmission((client) => client.initialized), true);
  await harness.manager.close();
});

test('activity oracle fences a runtime switch until old activity is idle', async () => {
  const firstRuntime = candidate('dddddddddddddddd', 'running-desktop', '0.150.0', 'd');
  const nextRuntime = candidate('eeeeeeeeeeeeeeee', 'running-desktop', '0.151.0', 'e');
  let active = true;
  const harness = createHarness({
    manifests: { first: manifest(firstRuntime), next: manifest(nextRuntime) },
    activityOracle: () => active
  });
  await harness.manager.start();
  const pending = await harness.manager.refreshCandidates('next');
  assert.equal(pending.state, 'runtime_switch_pending');
  assert.equal(pending.blockingCode, 'CODEX_RUNTIME_SWITCH_PENDING');
  assert.equal(harness.spawns.length, 1);
  assert.equal(harness.connections[0].closed, false);
  await assert.rejects(harness.manager.withClientAdmission(() => {}), AppServerManagerError);

  active = false;
  const switched = await harness.manager.start();
  assert.equal(switched.state, 'ready');
  assert.equal(switched.cli.path, nextRuntime.path);
  assert.equal(switched.runtimeGeneration, 'e'.repeat(32));
  assert.equal(harness.connections[0].closed, true);
  assert.equal(harness.spawns.length, 2);
  await harness.manager.close();
});

test('pending runtime switch polls the activity oracle and switches automatically after idle', async () => {
  const firstRuntime = candidate('dededededededede', 'running-desktop', '0.150.0', 'd');
  const nextRuntime = candidate('efefefefefefefef', 'running-desktop', '0.151.0', 'e');
  const timers = [];
  let active = true;
  const harness = createHarness({
    manifests: { first: manifest(firstRuntime), next: manifest(nextRuntime) },
    activityOracle: () => active,
    timers
  });
  await harness.manager.start();
  assert.equal((await harness.manager.refreshCandidates('next')).state, 'runtime_switch_pending');
  const poll = timers.find(({ delay, cleared }) => delay === 1000 && !cleared);
  assert.ok(poll);
  active = false;
  poll.fired = true;
  poll.callback();
  await flush();
  const switched = await harness.manager.getStatus();
  assert.equal(switched.state, 'ready');
  assert.equal(switched.cli.path, nextRuntime.path);
  assert.equal(harness.spawns.length, 2);
  await harness.manager.close();
});

test('account identity refresh reconnects immediately while idle and only marks pending while active', async () => {
  const runtime = candidate('abababababababab', 'running-desktop', '0.150.0', 'a');
  let planType = 'pro';
  let active = false;
  const generationResolver = ({ account }) => account.planType === 'pro'
    ? '1'.repeat(32)
    : '2'.repeat(32);
  const harness = createHarness({
    manifests: { first: manifest(runtime) },
    activityOracle: () => active,
    connectionOptions: () => ({
      accountProvider: () => ({ type: 'chatgpt', email: 'private@example.com', planType })
    }),
    generationResolver
  });
  assert.equal((await harness.manager.start()).runtimeGeneration, '1'.repeat(32));
  planType = 'team';
  const idleRefresh = await harness.manager.getStatus({ refresh: true });
  assert.equal(idleRefresh.state, 'ready');
  assert.equal(idleRefresh.runtimeGeneration, '2'.repeat(32));
  assert.equal(harness.spawns.length, 2);

  planType = 'pro';
  active = true;
  const pending = await harness.manager.getStatus({ refresh: true });
  assert.equal(pending.state, 'runtime_switch_pending');
  assert.equal(pending.runtimeGeneration, '2'.repeat(32));
  assert.equal(harness.spawns.length, 2);
  active = false;
  const resumed = await harness.manager.start();
  assert.equal(resumed.state, 'ready');
  assert.equal(resumed.runtimeGeneration, '1'.repeat(32));
  assert.equal(harness.spawns.length, 3);
  await harness.manager.close();
});

test('unexpected close changes only connection epoch, uses bounded restart delays and close cancels timers', async () => {
  const runtime = candidate('ffffffffffffffff', 'running-desktop', '0.150.0', 'f');
  const timers = [];
  let probes = 0;
  const harness = createHarness({
    manifests: { first: manifest(runtime) },
    timers,
    probeServer: async ({ client, expectedCodexHome, platform }) => {
      probes += 1;
      if (probes === 1) {
        const { probeCodexAppServer } = await import('../src/server/codex-app-server/capability-probe.mjs');
        return probeCodexAppServer({ client, expectedCodexHome, platform });
      }
      return {
        state: 'blocked', authorization: 'unknown', message: 'handshake failed',
        blockingCode: 'CODEX_APP_SERVER_HANDSHAKE_FAILED', codexHome: HOME,
        capabilities: { imageGeneration: false, threadLifecycle: false, account: false, model: false },
        providerCapabilities: null, account: null
      };
    }
  });
  const first = await harness.manager.start();
  harness.connections[0].crash();
  assert.equal((await harness.manager.getStatus()).state, 'restarting');
  assert.deepEqual(timers.map(({ delay }) => delay), [1]);
  for (let index = 0; index < 5; index += 1) {
    timers[index].callback();
    await flush();
  }
  const exhausted = await harness.manager.getStatus();
  assert.equal(exhausted.state, 'blocked');
  assert.equal(exhausted.blockingCode, 'CODEX_APP_SERVER_HANDSHAKE_FAILED');
  assert.equal(exhausted.runtimeGeneration, first.runtimeGeneration);
  assert.deepEqual(timers.map(({ delay }) => delay), [1, 2, 5, 10, 30]);
  assert.equal(harness.spawns.length, 6);

  const secondHarnessTimers = [];
  const secondHarness = createHarness({
    manifests: { first: manifest(runtime) },
    timers: secondHarnessTimers
  });
  await secondHarness.manager.start();
  secondHarness.connections[0].crash();
  await secondHarness.manager.close();
  assert.equal(secondHarnessTimers[0].cleared, true);
});

test('automatic restart and runtime refresh share one lifecycle gate and stale restart work cannot corrupt ready state', async () => {
  const firstRuntime = candidate('f1f1f1f1f1f1f1f1', 'running-desktop', '0.150.0', 'f');
  const nextRuntime = candidate('f2f2f2f2f2f2f2f2', 'running-desktop', '0.151.0', 'e');
  const timers = [];
  const restartProbeEntered = Promise.withResolvers();
  const releaseRestartProbe = Promise.withResolvers();
  let probes = 0;
  const harness = createHarness({
    manifests: { first: manifest(firstRuntime), next: manifest(nextRuntime) },
    timers,
    probeServer: async (options) => {
      probes += 1;
      if (probes === 2) {
        restartProbeEntered.resolve();
        await releaseRestartProbe.promise;
        return {
          state: 'blocked', authorization: 'unknown', message: 'stale restart failed',
          blockingCode: 'CODEX_APP_SERVER_HANDSHAKE_FAILED', codexHome: HOME,
          capabilities: { imageGeneration: false, threadLifecycle: false, account: false, model: false },
          providerCapabilities: null, account: null
        };
      }
      const { probeCodexAppServer } = await import('../src/server/codex-app-server/capability-probe.mjs');
      return probeCodexAppServer(options);
    }
  });
  await harness.manager.start();
  harness.connections[0].crash();
  const firstRestart = timers.find(({ delay, cleared }) => delay === 1 && !cleared);
  assert.ok(firstRestart);
  firstRestart.fired = true;
  firstRestart.callback();
  await restartProbeEntered.promise;
  let refreshCompleted = false;
  const refresh = harness.manager.refreshCandidates('next').then((value) => {
    refreshCompleted = true;
    return value;
  });
  await flush();
  assert.equal(refreshCompleted, false);
  releaseRestartProbe.resolve();
  const refreshed = await refresh;
  assert.equal(refreshed.state, 'ready');
  assert.equal(refreshed.cli.path, nextRuntime.path);
  const supersededRestart = timers.find(({ delay }) => delay === 2);
  assert.ok(supersededRestart);
  assert.equal(supersededRestart.cleared, true);
  supersededRestart.callback();
  await flush();
  assert.equal((await harness.manager.getStatus()).state, 'ready');
  assert.equal(await harness.manager.withClientAdmission((client) => client.initialized), true);
  await harness.manager.close();
});

test('switching to a different runtime starts a fresh bounded restart budget', async () => {
  const firstRuntime = candidate('f3f3f3f3f3f3f3f3', 'running-desktop', '0.150.0', 'f');
  const nextRuntime = candidate('f4f4f4f4f4f4f4f4', 'running-desktop', '0.151.0', 'e');
  const timers = [];
  const harness = createHarness({
    manifests: { first: manifest(firstRuntime), next: manifest(nextRuntime) },
    timers
  });
  await harness.manager.start();
  harness.connections[0].crash();
  const oldRestart = timers.find(({ delay, cleared }) => delay === 1 && !cleared);
  assert.ok(oldRestart);
  oldRestart.fired = true;
  oldRestart.callback();
  await flush();
  assert.equal((await harness.manager.getStatus()).state, 'ready');

  const switched = await harness.manager.refreshCandidates('next');
  assert.equal(switched.cli.path, nextRuntime.path);
  harness.connections.at(-1).crash();
  const newRestart = timers.findLast(({ delay, cleared }) => delay === 1 && !cleared);
  assert.ok(newRestart);
  assert.notEqual(newRestart, oldRestart);
  await harness.manager.close();
});

test('five short-lived successful restarts cannot reset the bounded restart budget', async () => {
  const runtime = candidate('1212121212121212', 'running-desktop', '0.150.0', '1');
  const timers = [];
  const harness = createHarness({ manifests: { first: manifest(runtime) }, timers });
  const initial = await harness.manager.start();
  harness.connections[0].crash();
  for (const delay of [1, 2, 5, 10, 30]) {
    const restartTimer = timers.find((timer) => !timer.fired && !timer.cleared && timer.delay === delay);
    assert.ok(restartTimer, `missing restart timer ${delay}`);
    restartTimer.fired = true;
    restartTimer.callback();
    await flush();
    const latest = harness.connections.at(-1);
    assert.equal((await harness.manager.getStatus()).state, 'ready');
    latest.crash();
  }
  const exhausted = await harness.manager.getStatus();
  assert.equal(exhausted.state, 'blocked');
  assert.equal(exhausted.blockingCode, 'CODEX_APP_SERVER_HANDSHAKE_FAILED');
  assert.equal(exhausted.runtimeGeneration, initial.runtimeGeneration);
  assert.equal(harness.spawns.length, 6);
  const stabilityTimers = timers.filter(({ delay }) => delay === 30_000);
  assert.equal(stabilityTimers.length, 5);
  assert.equal(stabilityTimers.every(({ cleared }) => cleared), true);
  await harness.manager.close();
});
