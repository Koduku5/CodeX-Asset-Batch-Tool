import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { screenplayStoragePaths } from '../engine/scripts/lib/project-storage-layout.mjs';
import { createWorkbenchFixture } from './fixtures/production-workbench.mjs';
import { readProductionWorkbench, writeProductionWorkbenchReadModels } from '../src/server/production-workbench-service.mjs';
import { readProductionWorkbenchIndex, projectProductionWorkbenchIndex } from '../src/server/production-workbench-index.mjs';
import { readProductionWorkbenchWorkspace, productionWorkbenchWorkspaceCacheEntries } from '../src/server/production-workbench-workspace.mjs';
import { coalesceProductionWorkbenchPageCacheRebuild, productionWorkbenchPageCacheRoot,
  writeProductionWorkbenchPageCache } from '../src/server/production-workbench-page-cache.mjs';
import { resolveProjectScreenplayRoot } from '../src/server/project-storage/layout.mjs';
import { productionDigest } from '../src/server/production-workbench-storage.mjs';

const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const json = path => readFile(path, 'utf8').then(JSON.parse);

test('page cache rejects corruption and partial installs, coalesces rebuilds, and is disposable', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-workbench-page-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixture = await createWorkbenchFixture(root, { ambiguous: true });
  await fixture.supervisor.startReview({ projectId: fixture.project.projectId });
  const data = await readProductionWorkbench(fixture.project);
  const cacheRoot = productionWorkbenchPageCacheRoot(fixture.project.projectRoot);
  const currentPath = join(cacheRoot, 'CURRENT.json');
  const current = await json(currentPath);
  const generation = join(cacheRoot, 'generations', current.buildId);
  const manifest = await json(join(generation, 'manifest.json'));
  const firstIndex = await readProductionWorkbenchIndex(fixture.project);
  assert.equal(firstIndex.assetCount, data.assets.length);
  assert.equal((await readProductionWorkbenchWorkspace(fixture.project, data.assets[0].key)).workspace.key,
    data.assets[0].key);

  const storage = screenplayStoragePaths(await resolveProjectScreenplayRoot(fixture.project.projectRoot));
  const authorityPaths = [storage.manifest, storage.screenplayRunState, storage.identityReviewCurrent,
    join(fixture.project.projectRoot, 'cache', 'screenplay', 'production-workbench', 'current.json')];
  const authorityBefore = await Promise.all(authorityPaths.map(path => readFile(path).then(sha256).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error))));
  assert.ok(authorityBefore.filter(Boolean).length >= 3, 'the deletion check covers populated business authority files');

  const wrongProject = { ...fixture.project, projectId: `${fixture.project.projectId}-other` };
  assert.equal(await readProductionWorkbenchIndex(wrongProject), null,
    'a cache installed for one project identity cannot be read as another project');

  const installed = await json(currentPath);
  const { hash: _installedHash, ...installedPayload } = installed;
  const incompatiblePayload = { ...installedPayload, protocol: 999 };
  await writeFile(currentPath, `${JSON.stringify({ ...incompatiblePayload,
    hash: productionDigest(incompatiblePayload) })}\n`, 'utf8');
  assert.equal(await readProductionWorkbenchIndex(fixture.project), null,
    'a cache from another build protocol is rejected');
  await writeFile(currentPath, `${JSON.stringify(installed)}\n`, 'utf8');

  const indexPath = join(cacheRoot, 'blobs', 'index', `${manifest.index.sha256}.json`);
  const corrupted = await json(indexPath);
  await writeFile(indexPath, `${JSON.stringify({ ...corrupted, assetCount: corrupted.assetCount + 1 })}\n`, 'utf8');
  assert.equal(await readProductionWorkbenchIndex(fixture.project), null,
    'a payload whose content no longer matches its digest is never served');
  await readProductionWorkbench(fixture.project);
  assert.equal((await readProductionWorkbenchIndex(fixture.project)).assetCount, data.assets.length);

  const installedBeforeFault = await json(currentPath);
  const index = projectProductionWorkbenchIndex(data);
  const workspaces = productionWorkbenchWorkspaceCacheEntries(data);
  const world = { schemaVersion: 1, projectId: data.projectId, revision: data.production.revision,
    world: data.production.world, worldOverview: data.worldOverview };
  await assert.rejects(writeProductionWorkbenchPageCache(fixture.project, { index, workspaces, world }, {
    maybeFault: point => { if (point === 'after_manifest_written') throw new Error('injected install interruption'); }
  }), /injected install interruption/u);
  assert.equal((await json(currentPath)).buildId, installedBeforeFault.buildId,
    'an unreferenced partial generation cannot replace the installed cache');
  assert.equal((await readProductionWorkbenchIndex(fixture.project)).assetCount, data.assets.length);

  let rebuildCount = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const rebuild = async () => { rebuildCount += 1; await gate; return 'rebuilt'; };
  const first = coalesceProductionWorkbenchPageCacheRebuild(fixture.project, rebuild);
  const second = coalesceProductionWorkbenchPageCacheRebuild(fixture.project, rebuild);
  await Promise.resolve();
  assert.equal(rebuildCount, 1);
  release();
  assert.deepEqual(await Promise.all([first, second]), ['rebuilt', 'rebuilt']);

  await rm(cacheRoot, { recursive: true, force: true });
  assert.equal(await readProductionWorkbenchIndex(fixture.project), null);
  const authorityAfter = await Promise.all(authorityPaths.map(path => readFile(path).then(sha256).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error))));
  assert.deepEqual(authorityAfter, authorityBefore,
    'deleting the page cache changes no review, formal, production, or frozen authority');
  await writeProductionWorkbenchReadModels(fixture.project, data);
  assert.equal((await readProductionWorkbenchIndex(fixture.project)).assetCount, data.assets.length);
});
