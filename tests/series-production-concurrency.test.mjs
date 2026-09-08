import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { SeriesAssetLibrary } from '../src/server/series-assets.mjs';
import { createSeriesProductionService } from '../src/server/series-production-service.mjs';
import { createGalleryService } from '../src/server/gallery-service.mjs';
import { createProjectExecutionCoordinator } from '../src/server/project-execution-coordinator.mjs';
import { ensureCurrentProjectLayoutV4 } from '../src/server/project-storage/current-project-layout.mjs';
import { createCurrentFormalAssetsDocument } from '../engine/scripts/lib/formal-assets-contract.mjs';
import { readProjectExecutionLease } from '../engine/scripts/lib/pipeline_runtime.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const writeJson = async (path, value) => {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, JSON.stringify(value));
};
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

test('ordinary preparation serializes reference synchronization without publishing temporary images', { timeout: 60_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'series-preparation-race-'));
  let release;
  let preparation;
  t.after(async () => {
    release?.();
    await preparation?.catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  const library = new SeriesAssetLibrary(root);
  const series = await library.create('Race');
  const projects = [1, 2].map((n) => ({ projectId: `s${n}`, projectRoot: join(root, 'projects', `s${n}`),
    seriesAssets: { enabled: true, seriesId: series.seriesId, seasonNumber: n } }));
  for (const project of projects) {
    await mkdir(project.projectRoot, { recursive: true });
    await ensureCurrentProjectLayoutV4(project.projectRoot);
  }
  const workspace = { workspaceRoot: root, getProject: async (id) => projects.find((p) => p.projectId === id) };
  const resolveProjectRoot = async (id) => (await workspace.getProject(id)).projectRoot;
  const gallery = createGalleryService({ resolveProjectRoot });
  let enter;
  let preparationLease;
  const entered = new Promise((resolve) => { enter = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const coordinator = createProjectExecutionCoordinator({ resolveProjectRoot });
  let holdNextPreparation = false;
  const service = createSeriesProductionService({ workspace, galleryService: gallery,
    withIdle: (id, operation) => coordinator.withProjectExecution(id, async () => {
      if (id === 's2' && holdNextPreparation) {
        holdNextPreparation = false;
        preparationLease = await readProjectExecutionLease(join(projects[1].projectRoot, 'cache/screenplay'));
        enter();
        await gate;
      }
      return operation();
    }) });
  const base = { category: 'characters', scriptSetting: 'base', productionNotes: 'new costume', appearanceCount: 1 };
  const rows = (n) => ['A', 'B'].map((name, index) => ({ ...base, sourceOrder: index + 1,
    assetId: `CHAR-00${index + 1}-EP1-S0${n}`, assetName: name, entityName: name, internalEntityId: name, internalAssetId: name,
    isDefault: true, decision: 'new', visualId: '',
    referenceVisualId: n === 1 ? '' : `visual-${hash(`s1\0${name}`)}`,
    historicalEntityId: n === 1 ? '' : `entity-${hash(`s1\0${name}`)}` }));
  for (const n of [1, 2]) {
    const project = projects[n - 1];
    await writeJson(join(project.projectRoot, 'cache/screenplay/正式资产.json'), createCurrentFormalAssetsDocument(
      rows(n).map(({ assetId, assetName, sourceOrder }) => ({ ...base, assetId, assetName, sourceOrder }))));
    await writeJson(join(project.projectRoot, 'cache/screenplay/series-usage.json'), { version: 1,
      settings: project.seriesAssets, sourceFingerprint: hash(project.projectId), assets: rows(n), pending: [] });
  }
  const publishSource = async (name) => {
    const asset = rows(1).find((row) => row.assetName === name);
    const sourcePath = `输出/资产图/角色/${asset.assetId}_${name}.png`;
    await mkdir(join(projects[0].projectRoot, '输出/资产图/角色'), { recursive: true });
    await writeFile(join(projects[0].projectRoot, sourcePath), PNG);
    await gallery.registerReceipt({ projectId: 's1', receipt: { ...asset, assetType: 'characters',
      imageId: `img-${hash(name)}`, sourcePath, status: 'current', backend: 'builtin' } });
    await service.sync('s1');
  };
  await publishSource('A');
  await service.sync('s2');
  holdNextPreparation = true;
  preparation = service.prepareGeneration('s2');
  await entered;
  assert.ok(preparationLease, 'series synchronization owns the project execution lease');
  await publishSource('B');
  const concurrentSync = service.sync('s2');
  // Another source may appear while this project's preparation holds its lease.
  await Promise.race([concurrentSync, new Promise((resolve) => setTimeout(resolve, 100))]);
  release();
  await Promise.all([preparation, concurrentSync]);
  const state = (await service.sync('s2')).assets.find((asset) => asset.assetName === 'B');
  assert.equal(state.status, 'ready_for_generation');
  assert.equal(state.temporaryImageId, undefined);
  assert.equal(state.referenceImageId, `img-${hash('B')}`);
  assert.equal((await gallery.list({ projectId: 's2' })).assets.length, 0);
  const visual = (await library.read(series.seriesId)).visuals.find((v) => v.sourceProjectId === 's2' && v.name === 'B');
  assert.equal(visual.provisional, true);
  assert.equal(visual.currentImage, undefined);
});
