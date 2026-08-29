import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createApplicationServer } from '../src/server/server.mjs';
import { createServerServices } from '../src/server/server-services.mjs';
import { createManagedCodexThreadStartCoordinator } from '../src/server/managed-codex-thread-lifecycle.mjs';
import {
  createPromptBranchClassificationAttemptStore
} from '../src/server/prompt-branch-classification/attempt-store.mjs';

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

const makeProductionRuntime = () => Object.freeze({
  recoverProject: async () => { throw new Error('not called'); },
  recheckQuarantinedResult: async () => { throw new Error('not called'); },
  discardQuarantinedResult: async () => { throw new Error('not called'); },
  resolveGenerationControl: async () => { throw new Error('not called'); },
  reconcileGallerySnapshot: async () => { throw new Error('not called'); },
  consumeGalleryRecovery: async () => { throw new Error('not called'); }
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
  assert.throws(() => createServerServices({
    softwareMode: true,
    softwareRoot: join(process.cwd(), '.invalid-classification-service-test'),
    promptBranchAppServerClassificationService: false
  }), /promptBranchAppServerClassificationService has an invalid contract/u);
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

test('desktop software composition enables one production coordinator and fails legacy lanes closed', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ka-imagegen-production-composition-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls = [];
  const managedCodexWorkspace = {
    workspaceRoot: join(root, 'KA后台任务-请勿操作'),
    prepare: async () => {
      calls.push('prepare-workspace');
      await mkdir(join(root, 'app-state'), { recursive: true });
    },
    captureSourceFingerprint: async () => { throw new Error('not called'); },
    prepareClaimStaging: async () => { throw new Error('not called'); },
    copyInput: async () => { throw new Error('not called'); }
  };
  const manager = {
    start: async () => { calls.push('start-manager'); return STATUS; },
    close: async () => { calls.push('close-manager'); },
    getStatus: async () => STATUS,
    startLogin: async () => ({ started: false, alreadyConnected: true }),
    withClientAdmission: async (operation) => {
      calls.push('classification-admission');
      return operation({}, {
        runtimeGeneration: STATUS.runtimeGeneration
      });
    },
    withAccountScopedClientAdmission: async () => { throw new Error('not called'); }
  };
  const coordinator = {
    start: async () => { calls.push('start-coordinator'); return { status: 'blocked' }; },
    shutdown: async () => { calls.push('shutdown-coordinator'); },
    hasActivity: () => false,
    inspect: () => ({
      lastError: {
        code: 'CODEX_THREAD_PINNING_UNSUPPORTED',
        message: '当前已审计 App Server 协议不支持活动线程置顶'
      }
    })
  };
  const workbookParser = {
    prewarm: async () => { calls.push('prewarm-parser'); },
    close: async () => { calls.push('close-parser'); },
    parseWorkbook: async () => { throw new Error('not called'); }
  };
  const server = createApplicationServer({
    desktopMode: true,
    capabilityToken: 'desktop-capability-'.padEnd(64, 'd'),
    softwareMode: true,
    softwareRoot: root,
    managedCodexApplicationStateRoot: join(root, 'app-state'),
    managedCodexWorkspace,
    codexAppServerManager: manager,
    imagegenProductionCoordinator: coordinator,
    imagegenProductionRuntime: makeProductionRuntime(),
    externalAssetWorkbookParser: workbookParser
  });
  try {
    const services = createServerServices({
      desktopMode: true,
      softwareMode: true,
      softwareRoot: root,
      managedCodexApplicationStateRoot: join(root, 'app-state'),
      managedCodexWorkspace,
      codexAppServerManager: manager,
      imagegenProductionCoordinator: coordinator,
      imagegenProductionRuntime: makeProductionRuntime(),
      externalAssetWorkbookParser: workbookParser
    });
    assert.equal(services.imagegenProductionEnabled, true);
    assert.strictEqual(services.imagegenProductionCoordinator, coordinator);
    assert.deepEqual(await services.codexStatusService.getStatus(), STATUS);
    assert.equal(await services.promptBranchAppServerClassificationService.assertAvailable(), true);
    assert.equal(
      JSON.parse(await readFile(
        join(root, 'app-state', 'prompt-branch-classification-attempts.v1.json'),
        'utf8'
      )).version,
      1
    );
    assert.deepEqual(services.imagegenProductionLanePorts.map((port) => port.lane), [
      'generation', 'gallery-revision', 'gallery-derivation'
    ]);
    assert.deepEqual(await services.builtinGenerationSupervisor.listPendingActions(), []);
    assert.deepEqual(await services.galleryRevisionSupervisor.listPendingActions(), []);
    await assert.rejects(
      services.builtinGenerationSupervisor.prepareDispatch({
        projectId: 'project-a', runId: 'run-stale'
      }),
      (error) => error?.code === 'LEGACY_IMAGEGEN_DISPATCH_DISABLED'
    );
    await assert.rejects(
      services.builtinGenerationSupervisor.recordDispatch({
        projectId: 'project-a',
        runId: 'run-stale',
        attemptId: '00000000-0000-4000-8000-000000000000',
        sessionDispatched: true,
        codexOpened: true,
        dispatchMode: 'codex-desktop-task'
      }),
      (error) => error?.code === 'LEGACY_IMAGEGEN_DISPATCH_RECEIPT_DISABLED'
    );
    assert.throws(
      () => services.galleryRevisionSupervisor.beginDispatch({
        projectId: 'project-a', batchId: `rev-batch-${'a'.repeat(32)}`
      }),
      (error) => error?.code === 'LEGACY_GALLERY_DISPATCH_DISABLED'
    );
    await assert.rejects(
      services.galleryRevisionSupervisor.markManualHandoff({
        projectId: 'project-a', batchId: `rev-batch-${'a'.repeat(32)}`
      }),
      (error) => error?.code === 'LEGACY_GALLERY_FALLBACK_DISABLED'
    );
    await assert.rejects(
      services.galleryRevisionSupervisor.recordDispatchReceipt({
        projectId: 'project-a',
        batchId: `rev-batch-${'a'.repeat(32)}`,
        lane: 'gallery-revision',
        dispatchAttemptId: 'b'.repeat(32),
        sessionDispatched: true,
        controllerAccepted: false,
        dispatchMode: 'codex-desktop-task'
      }),
      (error) => error?.code === 'LEGACY_GALLERY_DISPATCH_RECEIPT_DISABLED'
    );
    await assert.rejects(
      services.galleryRevisionService.recoverBatch({
        projectId: 'project-a', batchId: `rev-batch-${'a'.repeat(32)}`
      }),
      (error) => error?.code === 'LEGACY_GALLERY_RECOVERY_DISABLED'
    );

    const prewarm = await server.prewarmServices();
    assert.equal(prewarm.length, 4);
    assert.equal(calls.indexOf('start-coordinator') > calls.indexOf('start-manager'), true);
    assert.equal(calls.indexOf('start-coordinator') > calls.indexOf('prepare-workspace'), true);
  } finally {
    await closeServer(server);
  }
  assert.equal(calls.indexOf('shutdown-coordinator') < calls.indexOf('close-manager'), true);
});

test('production coordinator starts its retry loop after failed foundation prewarm', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ka-imagegen-production-prewarm-retry-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls = [];
  const managedCodexWorkspace = {
    workspaceRoot: join(root, 'KA后台任务-请勿操作'),
    prepare: async () => {
      calls.push('prepare-workspace');
      throw new Error('workspace unavailable');
    },
    captureSourceFingerprint: async () => { throw new Error('not called'); },
    prepareClaimStaging: async () => { throw new Error('not called'); },
    copyInput: async () => { throw new Error('not called'); }
  };
  const manager = {
    start: async () => {
      calls.push('start-manager');
      throw new Error('manager unavailable');
    },
    close: async () => { calls.push('close-manager'); },
    getStatus: async () => STATUS,
    startLogin: async () => ({ started: false, alreadyConnected: true }),
    withClientAdmission: async () => { throw new Error('not called'); },
    withAccountScopedClientAdmission: async () => { throw new Error('not called'); }
  };
  const coordinator = {
    start: async () => {
      calls.push('start-coordinator');
      return { status: 'blocked' };
    },
    shutdown: async () => { calls.push('shutdown-coordinator'); },
    hasActivity: () => false,
    inspect: () => ({ lastError: null })
  };
  const workbookParser = {
    prewarm: async () => {
      calls.push('prewarm-parser');
      throw new Error('parser unavailable');
    },
    close: async () => { calls.push('close-parser'); },
    parseWorkbook: async () => { throw new Error('not called'); }
  };
  const server = createApplicationServer({
    desktopMode: true,
    capabilityToken: 'desktop-capability-'.padEnd(64, 'd'),
    softwareMode: true,
    softwareRoot: root,
    managedCodexApplicationStateRoot: join(root, 'app-state'),
    managedCodexWorkspace,
    codexAppServerManager: manager,
    imagegenProductionCoordinator: coordinator,
    imagegenProductionRuntime: makeProductionRuntime(),
    externalAssetWorkbookParser: workbookParser
  });
  try {
    const prewarm = await server.prewarmServices();
    assert.deepEqual(prewarm.map(({ status }) => status), [
      'rejected', 'rejected', 'rejected', 'fulfilled'
    ]);
    assert.equal(calls.indexOf('start-coordinator') > calls.indexOf('prewarm-parser'), true);
    assert.equal(calls.indexOf('start-coordinator') > calls.indexOf('prepare-workspace'), true);
    assert.equal(calls.indexOf('start-coordinator') > calls.indexOf('start-manager'), true);
  } finally {
    await closeServer(server);
  }
});

test('desktop classification blocks new claims when startup finds an active persisted attempt', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ka-classification-recovery-gate-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const applicationStateRoot = join(root, 'app-state');
  await mkdir(applicationStateRoot, { recursive: true });
  const store = createPromptBranchClassificationAttemptStore({
    stateFile: join(applicationStateRoot, 'prompt-branch-classification-attempts.v1.json'),
    createClaimId: () => 'classification-startup-active'
  });
  await store.initialize();
  await store.attemptIdentityFactory({
    version: 1,
    projectId: 'project-0001',
    lane: 'generation',
    executionId: 'execution-0001',
    unitKind: 'page',
    unitKey: '角色:CHAR-001',
    retryIndex: 0,
    runtimeGeneration: STATUS.runtimeGeneration
  });
  let admissions = 0;
  const manager = {
    getStatus: async () => STATUS,
    startLogin: async () => ({ started: false, alreadyConnected: true }),
    withClientAdmission: async (operation) => {
      admissions += 1;
      return operation({}, { runtimeGeneration: STATUS.runtimeGeneration });
    }
  };
  const services = createServerServices({
    desktopMode: true,
    softwareMode: true,
    softwareRoot: join(root, 'software'),
    managedCodexApplicationStateRoot: applicationStateRoot,
    codexAppServerManager: manager,
    imagegenProductionEnabled: false
  });
  await assert.rejects(
    services.promptBranchAppServerClassificationService.assertAvailable(),
    (error) => error?.code === 'CODEX_CLASSIFICATION_RECOVERY_REQUIRED'
      && error.protectedRecovery === true
  );
  assert.equal(admissions, 0);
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
