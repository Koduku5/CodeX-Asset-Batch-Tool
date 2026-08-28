import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import {
  createImagegenProductionServiceComposition,
  resolveImagegenProductionEnabled
} from '../src/server/imagegen-production-service-composition.mjs';
import { createServerServices } from '../src/server/server-services.mjs';

const applicationStateRoot = resolve('test-app-state');
const productionWorkspace = Object.freeze({
  workspaceRoot: resolve('managed-workspace'),
  prepare: async () => {},
  prepareClaimStaging: async () => {},
  copyInput: async () => {}
});
const threadStartCoordinator = Object.freeze({ coordinator: true });

test('production mode inference and validation preserve the desktop workspace contract', () => {
  assert.equal(resolveImagegenProductionEnabled({
    configured: undefined,
    softwareWorkspace: null,
    desktopMode: false,
    managedCodexApplicationStateRoot: null,
    managedCodexWorkspace: null,
    managedCodexThreadStartCoordinator: null
  }), false);
  assert.equal(resolveImagegenProductionEnabled({
    configured: undefined,
    softwareWorkspace: {},
    desktopMode: true,
    managedCodexApplicationStateRoot: applicationStateRoot,
    managedCodexWorkspace: productionWorkspace,
    managedCodexThreadStartCoordinator: threadStartCoordinator
  }), true);
  assert.equal(resolveImagegenProductionEnabled({
    configured: false,
    softwareWorkspace: {},
    desktopMode: true,
    managedCodexApplicationStateRoot: applicationStateRoot,
    managedCodexWorkspace: productionWorkspace,
    managedCodexThreadStartCoordinator: threadStartCoordinator
  }), false);
  assert.throws(() => resolveImagegenProductionEnabled({
    configured: 'true',
    softwareWorkspace: {},
    desktopMode: true,
    managedCodexApplicationStateRoot: applicationStateRoot,
    managedCodexWorkspace: productionWorkspace,
    managedCodexThreadStartCoordinator: threadStartCoordinator
  }), /imagegenProductionEnabled must be boolean/u);
  assert.throws(() => resolveImagegenProductionEnabled({
    configured: true,
    softwareWorkspace: null,
    desktopMode: true,
    managedCodexApplicationStateRoot: applicationStateRoot,
    managedCodexWorkspace: productionWorkspace,
    managedCodexThreadStartCoordinator: threadStartCoordinator
  }), /production ImageGen requires desktop software mode/u);
  assert.throws(() => resolveImagegenProductionEnabled({
    configured: true,
    softwareWorkspace: {},
    desktopMode: true,
    managedCodexApplicationStateRoot: applicationStateRoot,
    managedCodexWorkspace: {
      prepareClaimStaging: async () => {},
      copyInput: async () => {}
    },
    managedCodexThreadStartCoordinator: threadStartCoordinator
  }), /managedCodexWorkspace must expose an absolute workspaceRoot and prepare/u);
  assert.throws(() => resolveImagegenProductionEnabled({
    configured: true,
    softwareWorkspace: {},
    desktopMode: true,
    managedCodexApplicationStateRoot: applicationStateRoot,
    managedCodexWorkspace: {
      workspaceRoot: resolve('incomplete-managed-workspace'),
      prepare: async () => {}
    },
    managedCodexThreadStartCoordinator: threadStartCoordinator
  }), /prepareClaimStaging and copyInput/u);
});

test('disabled production composition does not construct scheduler-owned services', () => {
  const productionOptions = {};
  Object.defineProperty(productionOptions, 'imagegenProductionCoordinator', {
    get: () => assert.fail('disabled composition must not read production options')
  });
  const composition = createImagegenProductionServiceComposition({
    enabled: false,
    productionOptions
  }, {
    createLanePorts: () => assert.fail('disabled composition must not create lane ports'),
    createCoordinator: () => assert.fail('disabled composition must not create a coordinator'),
    defaultRunAppServerAttempt: () => assert.fail('disabled composition must not run attempts')
  });
  assert.equal(Object.isFrozen(composition), true);
  assert.deepEqual(composition, { lanePorts: null, coordinator: null });
});

test('disabled server composition never reads production-only option accessors', () => {
  const options = {
    softwareMode: false,
    installationRoot: process.cwd(),
    imagegenProductionEnabled: false
  };
  Object.defineProperty(options, 'imagegenProductionCoordinator', {
    get: () => assert.fail('disabled server composition must not read production options')
  });
  const services = createServerServices(options);
  assert.equal(services.imagegenProductionEnabled, false);
  assert.equal(services.imagegenProductionCoordinator, null);
});

test('production composition wires the three-lane port and coordinator factories exactly once', () => {
  const manager = Object.freeze({ withAccountScopedClientAdmission: async () => {} });
  const builtinGenerationSupervisor = Object.freeze({ generation: true });
  const galleryRevisionSupervisor = Object.freeze({ gallery: true });
  const resolveProjectRecord = async () => ({ projectId: 'project-a' });
  const releaseProjectExecution = async () => {};
  const renewProjectExecution = async () => {};
  const runAppServerAttempt = async () => {};
  const createPinAdapter = () => ({ pin: true });
  const openScheduler = async () => ({ scheduler: true });
  const lanePorts = Object.freeze([{ lane: 'generation' }]);
  const coordinator = Object.freeze({
    start: async () => {},
    shutdown: async () => {},
    hasActivity: () => false,
    inspect: () => ({ lastError: null })
  });
  const laneCalls = [];
  const coordinatorCalls = [];

  const composition = createImagegenProductionServiceComposition({
    enabled: true,
    codexAppServerManager: manager,
    managedCodexApplicationStateRoot: applicationStateRoot,
    managedCodexWorkspace: productionWorkspace,
    managedCodexThreadStartCoordinator: threadStartCoordinator,
    builtinGenerationSupervisor,
    galleryRevisionSupervisor,
    resolveProjectRecord,
    releaseProjectExecution,
    renewProjectExecution,
    productionOptions: {
      runImagegenAppServerAttempt: runAppServerAttempt,
      createImagegenThreadPinAdapter: createPinAdapter,
      openImagegenGlobalScheduler: openScheduler
    }
  }, {
    createLanePorts: (options) => {
      laneCalls.push(options);
      return lanePorts;
    },
    createCoordinator: (options) => {
      coordinatorCalls.push(options);
      return coordinator;
    },
    defaultRunAppServerAttempt: () => assert.fail('an injected attempt must take precedence')
  });

  assert.equal(Object.isFrozen(composition), true);
  assert.strictEqual(composition.lanePorts, lanePorts);
  assert.strictEqual(composition.coordinator, coordinator);
  assert.deepEqual(laneCalls, [{
    builtinGenerationSupervisor,
    galleryRevisionSupervisor,
    resolveProjectRecord,
    releaseProjectExecution,
    renewProjectExecution
  }]);
  assert.deepEqual(coordinatorCalls, [{
    applicationStateRoot,
    codexAppServerManager: manager,
    managedCodexWorkspace: productionWorkspace,
    managedCodexThreadStartCoordinator: threadStartCoordinator,
    lanePorts,
    runAppServerAttempt,
    createPinAdapter,
    openScheduler
  }]);
});

test('desktop server composition constructs the real three-lane production coordinator by default', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-production-composition-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const managedCodexWorkspace = {
    workspaceRoot: join(root, 'managed-workspace'),
    prepare: async () => {},
    captureSourceFingerprint: async () => ({ sha256: 'a'.repeat(64) }),
    prepareClaimStaging: async () => {},
    copyInput: async () => {}
  };
  const codexAppServerManager = {
    getStatus: async () => ({ state: 'ready' }),
    startLogin: async () => ({ started: false }),
    withClientAdmission: async () => {
      throw new Error('not called during composition');
    },
    withAccountScopedClientAdmission: async () => {
      throw new Error('not called during composition');
    }
  };
  const services = createServerServices({
    desktopMode: true,
    softwareMode: true,
    softwareRoot: root,
    managedCodexApplicationStateRoot: join(root, 'app-state'),
    managedCodexWorkspace,
    codexAppServerManager
  });

  assert.deepEqual(services.imagegenProductionLanePorts.map(({ lane }) => lane), [
    'generation',
    'gallery-revision',
    'gallery-derivation'
  ]);
  assert.equal(typeof services.imagegenProductionCoordinator.start, 'function');
  assert.equal(typeof services.imagegenProductionCoordinator.shutdown, 'function');
  assert.equal(typeof services.imagegenProductionCoordinator.hasActivity, 'function');
  assert.equal(typeof services.imagegenProductionCoordinator.inspect, 'function');
  assert.equal(services.imagegenProductionCoordinator.hasActivity(), false);
  await services.imagegenProductionCoordinator.shutdown();
});

test('production composition fails closed on missing account admission or coordinator methods', () => {
  const productionOptions = {};
  Object.defineProperty(productionOptions, 'imagegenProductionCoordinator', {
    get: () => assert.fail('manager validation must precede production option reads')
  });
  assert.throws(() => createImagegenProductionServiceComposition({
    enabled: true,
    codexAppServerManager: {},
    productionOptions
  }), /one account-scoped Codex App Server manager/u);

  assert.throws(() => createImagegenProductionServiceComposition({
    enabled: true,
    codexAppServerManager: { withAccountScopedClientAdmission: async () => {} },
    productionOptions: {
      imagegenProductionLanePorts: [],
      imagegenProductionCoordinator: {
        start: async () => {},
        shutdown: async () => {},
        hasActivity: () => false
      }
    }
  }), /imagegenProductionCoordinator has an invalid contract/u);
});
