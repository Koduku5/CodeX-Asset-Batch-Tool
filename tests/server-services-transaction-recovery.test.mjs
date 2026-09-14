import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createServerServices,
  recoverIsolatedProjectTransactions
} from '../src/server/server-services.mjs';
import { createApplicationServer } from '../src/server/server.mjs';
import { galleryBrowseProjectionPath } from '../src/server/gallery/browse-projection.mjs';
import { galleryBrowseDirtyIntentPath } from '../src/server/gallery/projection-maintenance.mjs';

const makeServices = async (context, recoverPendingTransaction) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-server-recovery-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const engineRoot = path.join(root, 'engine');
  const softwareRoot = path.join(root, 'software');
  await mkdir(path.join(engineRoot, 'assets'), { recursive: true });
  const services = createServerServices({
    engineRoot,
    softwareRoot,
    recoverPendingTransaction
  });
  await services.softwareWorkspace.initialize();
  const project = await services.softwareWorkspace.createProject('Recovery Test');
  return { services, project };
};

test('ensureReady eagerly recovers each available isolated project exactly once', async (context) => {
  const recovered = [];
  const { services, project } = await makeServices(context, async (cacheDir) => {
    recovered.push(cacheDir);
  });

  await Promise.all([services.ensureReady(), services.ensureReady()]);
  assert.deepEqual(recovered, [await realpath(path.join(project.projectRoot, 'cache', 'screenplay'))]);
  await services.ensureReady();
  assert.equal(recovered.length, 1);
});

test('software service bundle exposes gallery import operations to API routes', async (context) => {
  const { services } = await makeServices(context, async () => undefined);

  assert.equal(typeof services.galleryImportService?.listImportTargets, 'function');
  assert.equal(typeof services.galleryImportService?.importImage, 'function');
  assert.equal(typeof services.galleryImportService?.bindExternalAsset, 'function');
  assert.equal(typeof services.galleryImportService?.unbindExternalAsset, 'function');
});

test('application prewarm recovers a persisted gallery dirty intent at startup', async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-gallery-startup-recovery-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const engineRoot = path.join(root, 'engine');
  const softwareRoot = path.join(root, 'software');
  await mkdir(path.join(engineRoot, 'assets'), { recursive: true });
  const setup = createServerServices({ engineRoot, softwareRoot });
  await setup.softwareWorkspace.initialize();
  const project = await setup.softwareWorkspace.createProject('Gallery Recovery Test');
  const intentPath = galleryBrowseDirtyIntentPath(project.projectRoot);
  await mkdir(path.dirname(intentPath), { recursive: true });
  await writeFile(intentPath, JSON.stringify({
    version: 1,
    projectId: project.projectId,
    intentId: '7'.repeat(32),
    full: true,
    affectedAssetKeys: [],
    affectedStyleIds: [],
    updatedAt: '2026-09-14T00:00:00.000Z'
  }));
  const parser = {
    prewarm: async () => undefined,
    close: async () => undefined,
    parseWorkbook: async () => { throw new Error('not called'); }
  };
  const server = createApplicationServer({
    engineRoot,
    softwareRoot,
    externalAssetWorkbookParser: parser
  });
  try {
    const results = await server.prewarmServices();
    assert.equal(results.at(-1).status, 'fulfilled');
    await assert.rejects(readFile(intentPath, 'utf8'), { code: 'ENOENT' });
    const projection = JSON.parse(await readFile(
      galleryBrowseProjectionPath(project.projectRoot),
      'utf8'
    ));
    assert.equal(projection.projectId, project.projectId);
    assert.equal(projection.sync.status, 'ready');
  } finally {
    await server.shutdownTasks();
  }
});

test('ensureReady treats a missing screenplay cache as having no transaction to recover', async (context) => {
  let recoverCalls = 0;
  const { services, project } = await makeServices(context, async () => {
    recoverCalls += 1;
  });
  await rm(path.join(project.projectRoot, 'cache', 'screenplay'), { recursive: true });

  await services.ensureReady();

  assert.equal(recoverCalls, 0);
});

test('ensureReady fails closed and permits retry when project recovery fails', async (context) => {
  let attempts = 0;
  const { services } = await makeServices(context, async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('damaged transaction');
  });

  await assert.rejects(
    services.ensureReady(),
    (error) => error.code === 'PROJECT_TRANSACTION_RECOVERY_UNAVAILABLE' && error.status === 503
  );
  await services.ensureReady();
  assert.equal(attempts, 2);
});

test('eager recovery rejects a cache root resolved outside its verified project', async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-server-recovery-containment-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const projectRoot = path.join(root, 'project');
  const outsideCache = path.join(root, 'outside-cache');
  await Promise.all([
    mkdir(projectRoot, { recursive: true }),
    mkdir(outsideCache, { recursive: true })
  ]);
  let recoverCalls = 0;
  const project = {
    rootPath: projectRoot,
    metadata: { storageMode: 'isolated-project', availability: 'available' }
  };
  const projectIndex = {
    scanResolvedProjects: async () => [project],
    verifyProjectResolution: async () => true
  };

  await assert.rejects(
    recoverIsolatedProjectTransactions({
      projectIndex,
      resolveProjectCache: async () => outsideCache,
      recoverTransaction: async () => { recoverCalls += 1; }
    }),
    (error) => error.code === 'PROJECT_TRANSACTION_RECOVERY_UNAVAILABLE' && error.status === 503
  );
  assert.equal(recoverCalls, 0);
});

test('eager recovery rejects a missing cache reached through a directory link', async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-server-recovery-linked-cache-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const projectRoot = path.join(root, 'project');
  const outsideCache = path.join(root, 'outside-cache');
  await Promise.all([mkdir(projectRoot), mkdir(outsideCache)]);
  try {
    await symlink(
      outsideCache,
      path.join(projectRoot, 'cache'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
  } catch (error) {
    if (['EPERM', 'EACCES', 'UNKNOWN'].includes(error?.code)) {
      context.skip(`directory links unavailable: ${error.code}`);
      return;
    }
    throw error;
  }
  let recoverCalls = 0;
  const project = {
    rootPath: projectRoot,
    metadata: { storageMode: 'isolated-project', availability: 'available' }
  };
  const projectIndex = {
    scanResolvedProjects: async () => [project],
    verifyProjectResolution: async () => true
  };

  await assert.rejects(
    recoverIsolatedProjectTransactions({
      projectIndex,
      recoverTransaction: async () => { recoverCalls += 1; }
    }),
    (error) => error.code === 'PROJECT_TRANSACTION_RECOVERY_UNAVAILABLE' && error.status === 503
  );
  assert.equal(recoverCalls, 0);
});
