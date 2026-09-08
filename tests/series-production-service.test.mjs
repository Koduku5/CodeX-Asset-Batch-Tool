import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, mkdir, writeFile, readFile, rm, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SeriesAssetLibrary } from '../src/server/series-assets.mjs';
import { createSeriesProductionService } from '../src/server/series-production-service.mjs';
import { createGalleryService } from '../src/server/gallery-service.mjs';
import { createGalleryRevisionService } from '../src/server/gallery-revision-service.mjs';
import { createCurrentFormalAssetsDocument } from '../engine/scripts/lib/formal-assets-contract.mjs';
import { migrateSeasonProject } from '../src/server/season-migration.mjs';
import { preflightSeasonMigration } from '../src/server/season-migration-preflight.mjs';
import { readSeasonAdoptedImages } from '../engine/scripts/lib/season-adopted-images.mjs';
import { buildImageQueueItems } from '../engine/scripts/lib/image_queue_item_builder.mjs';
import { makeGenerationGalleryReceipt } from '../engine/scripts/lib/image-job/gallery-receipt.mjs';
import { resolve } from 'node:path';
import { deriveWorkbenchAssetCompletion, loadWorkbenchGallerySelection } from '../src/ui/services/workbench-asset-completion.mjs';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const PNG2 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');
const hash = (s) => createHash('sha256').update(s).digest('hex');
const writeJson = async (path, value) => { await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, JSON.stringify(value)); };

test('non-series preparation does not acquire an idle lease', async () => {
  const service = createSeriesProductionService({
    workspace: { workspaceRoot: tmpdir(), getProject: async () => ({ seriesAssets: { enabled: false } }) },
    withIdle: async () => { throw new Error('active generation owns the lease'); }
  });
  await service.prepareGeneration('ordinary');
  await service.sync('ordinary');
});

for (const legacyPending of [false, true]) test(`reselecting a trashed source survives ${legacyPending ? 'legacy flat-path' : 'grouped-path'} interrupted import replay`, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'series-reselect-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const library = new SeriesAssetLibrary(root);
  const series = await library.create('改选回归');
  const projects = [1, 2].map((n) => ({ projectId: `s${n}`, projectRoot: join(root, `projects/s${n}`),
    seriesAssets: { enabled: true, seriesId: series.seriesId, seasonNumber: n } }));
  const workspace = { workspaceRoot: root, listProjects: async () => projects,
    getProject: async (id) => projects.find((p) => p.projectId === id) };
  const gallery = createGalleryService({ resolveProjectRoot: async (id) => (await workspace.getProject(id)).projectRoot });
  let imports = 0;
  const service = createSeriesProductionService({ workspace, galleryService: { ...gallery,
    registerReceipt: async (input) => {
      imports++;
      if (legacyPending && imports === 3) {
        // An older release froze a flat delivery path before writing its receipt.
        const pendingPath = join(projects[1].projectRoot, '.ka/state/series/production.json');
        const document = JSON.parse(await readFile(pendingPath, 'utf8'));
        const flat = `输出/资产图/角色/${input.receipt.assetId}_${input.receipt.assetName}.png`;
        await copyFile(join(projects[1].projectRoot, input.receipt.sourcePath), join(projects[1].projectRoot, flat));
        document.assets[input.receipt.assetId].pendingImport.relativePath = flat;
        await writeJson(pendingPath, document);
        input = { ...input, receipt: { ...input.receipt, sourcePath: flat } };
      }
      const result = await gallery.registerReceipt(input);
      if (imports === 3) throw new Error('interrupted reselect import');
      return result;
    }
  } });
  const assets = ['A', 'B'].map((name, index) => ({ assetId: `CHAR-00${index + 1}-EP1-S01`,
    assetName: name, category: 'characters', scriptSetting: name, productionNotes: '已定稿',
    internalEntityId: 'person', entityName: '小明', internalAssetId: name, isDefault: index === 0,
    decision: 'new', historicalEntityId: '', visualId: '', referenceVisualId: '' }));
  const usage = (project, rows) => writeJson(join(project.projectRoot, 'cache/screenplay/series-usage.json'), {
    version: 1, settings: project.seriesAssets, sourceFingerprint: hash(project.projectId), pending: [], assets: rows
  });
  await usage(projects[0], assets);
  await service.sync('s1');
  for (const asset of assets) {
    const sourcePath = `输出/资产图/角色/${asset.assetId}_${asset.assetName}.png`;
    await mkdir(join(projects[0].projectRoot, '输出/资产图/角色'), { recursive: true });
    await writeFile(join(projects[0].projectRoot, sourcePath), PNG);
    await gallery.registerReceipt({ projectId: 's1', receipt: { ...asset, assetType: 'characters',
      imageId: `img-${hash(asset.assetName)}`, sourcePath, status: 'current', backend: 'builtin' } });
  }
  await service.sync('s1');
  const select = (index) => usage(projects[1], [{ ...assets[index], internalAssetId: 'local', decision: 'reuse',
    historicalEntityId: `entity-${hash('s1\0person')}`, visualId: `visual-${hash(`s1\0${assets[index].internalAssetId}`)}` }]);
  await select(0);
  const original = (await service.sync('s2')).assets[0].imageId;
  await select(1);
  await service.sync('s2');
  await select(0);
  await assert.rejects(service.sync('s2'), /interrupted reselect import/u);
  const pending = JSON.parse(await readFile(join(projects[1].projectRoot, '.ka/state/series/production.json'), 'utf8'));
  const pendingId = pending.assets[assets[0].assetId].pendingImport.imageId;
  assert.notEqual(pendingId, original);
  const recovered = createSeriesProductionService({ workspace, galleryService: gallery });
  for (let i = 0; i < 2; i++) {
    const state = (await recovered.sync('s2')).assets[0];
    assert.equal(state.imageId, pendingId);
    assert.equal(state.missingImage, null);
    const view = await gallery.list({ projectId: 's2' });
    assert.equal(view.assets.length, 1);
    assert.equal(view.assets[0].currentImageId, pendingId);
    assert.equal(view.assets[0].versions.length, 1);
  }
  const trash = await gallery.listTrash({ projectId: 's2', purgeExpired: false });
  assert.ok(trash.entries.some((entry) => entry.imageIds.includes(original)));
});

test('reviewed entity reassignment creates one replacement visual and preserves existing season references', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'season-reassign-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const library = new SeriesAssetLibrary(root);
  const series = await library.create('审核改认实体');
  const project = { projectId: 's2', projectRoot: join(root, 'projects/s2'),
    seriesAssets: { enabled: true, seriesId: series.seriesId, seasonNumber: 2 } };
  const workspace = { workspaceRoot: root, getProject: async () => project };
  const service = createSeriesProductionService({ workspace,
    galleryService: { list: async () => ({ assets: [] }) } });
  const asset = { assetId: 'CHAR-001-EP1-S02', assetName: '小明', category: 'characters',
    internalEntityId: 'person', internalAssetId: 'base', decision: 'new', isDefault: true,
    scriptSetting: '礼服', productionNotes: '黑色礼服', visualId: '', referenceVisualId: '' };
  const usage = { version: 1, settings: project.seriesAssets, sourceFingerprint: hash('s2'), assets: [asset], pending: [] };
  const usagePath = join(project.projectRoot, 'cache/screenplay/series-usage.json');
  await writeJson(usagePath, usage);
  assert.equal((await service.sync('s2')).assets[0].status, 'unpictured');
  const initial = await library.read(series.seriesId);
  const originalVisual = structuredClone(initial.visuals[0]);
  const historicalEntityId = `entity-${hash('historical')}`;
  const referenceVisualId = `visual-${hash('historical')}`;
  initial.entities.push({ entityId: historicalEntityId, name: '历史小明', category: 'characters' });
  initial.visuals.push({ visualId: referenceVisualId, entityId: historicalEntityId,
    sourceAssetId: 'CHAR-001-EP1-S01', sourceProjectId: 's1', version: 1 });
  const dependent = { projectId: 's3', sealId: hash('s3'), assets: [structuredClone(initial.seasons[0].assets[0])] };
  initial.seasons.push(dependent);
  await writeJson(join(await library.path(series.seriesId), 'library.json'), initial);
  Object.assign(asset, { historicalEntityId, referenceVisualId });
  await writeJson(usagePath, usage);

  assert.equal((await service.sync('s2')).assets[0].status, 'waiting_source');
  const revised = await library.read(series.seriesId);
  const replacement = revised.visuals.find((v) => v.sourceAssetId === asset.assetId && v.entityId === historicalEntityId);
  assert.ok(replacement);
  assert.notEqual(replacement.visualId, originalVisual.visualId);
  assert.equal(replacement.provisional, true);
  assert.deepEqual(revised.visuals.find((v) => v.visualId === originalVisual.visualId), { ...originalVisual, retired: true });
  assert.deepEqual(revised.seasons.find((s) => s.projectId === 's3'), dependent);
  assert.equal(revised.seasons.find((s) => s.projectId === 's2').assets[0].visualId, replacement.visualId);
  await service.prepareGeneration('s2');
  await service.sync('s2');
  assert.deepEqual(await library.read(series.seriesId), revised);

  // Explicit reuse of a visual belonging to another entity must still fail.
  Object.assign(asset, { decision: 'reuse', visualId: originalVisual.visualId });
  await writeJson(usagePath, usage);
  await assert.rejects(service.sync('s2'), /跨季造型引用不一致/u);
  assert.deepEqual(await library.read(series.seriesId), revised);
});

test('season migration preserves immutable gallery identity, selection and revision adoption', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'season-migration-gallery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const gallery = createGalleryService({ resolveProjectRoot: async () => root });
  const asset = { assetId: 'CHAR-001-EP1', assetName: '小明', assetType: 'characters', category: 'characters',
    scriptSetting: '小明常服', productionNotes: '已定常服', sourceOrder: 1, appearanceCount: 1 };
  const { assetType, ...formal } = asset;
  await writeJson(join(root, 'cache/screenplay/正式资产.json'), createCurrentFormalAssetsDocument([formal]));
  await writeJson(join(root, 'cache/screenplay/asset-identity-usage.json'), { version: 1, assets: [{ ...formal,
    internalAssetId: 'form-school', internalEntityId: 'person-ming', entityName: '小明', isDefault: true, decision: 'new' }] });
  const path = '输出/资产图/角色/CHAR-001-EP1_小明.png';
  await mkdir(join(root, '输出/资产图/角色'), { recursive: true });
  await writeFile(join(root, path), PNG);
  const imageId = `img-${hash('migration-primary')}`;
  await gallery.registerReceipt({ projectId: 'migrate', receipt: { ...asset, imageId, sourcePath: path, backend: 'builtin', status: 'current' } });
  const receiptPath = join(root, '.ka/state/gallery/receipts', `${imageId}.json`);
  const receiptBefore = await readFile(receiptPath);
  const migrationPlan = await preflightSeasonMigration({ projectRoot: root, projectId: 'migrate' }, 1);
  await migrateSeasonProject({ projectRoot: root, projectId: 'migrate', migrationPlan, softwareScriptsRoot: resolve('engine/scripts'),
    settings: { enabled: true, seriesId: 'series-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', seasonNumber: 1 } });
  const view = await gallery.list({ projectId: 'migrate' });
  assert.equal(view.assets.length, 1);
  assert.equal(view.assets[0].assetId, 'CHAR-001-EP1-S01');
  assert.equal(view.assets[0].currentImageId, imageId);
  assert.deepEqual(await readFile(receiptPath), receiptBefore);
  assert.deepEqual((await gallery.readImage({ projectId: 'migrate', imageId })).bytes, PNG);
  assert.equal((await readSeasonAdoptedImages(root)).images.get('CHAR-001-EP1-S01'), imageId);
  const queueInput = { skillRoot: root, externalAssetSource: true, config: { sheetOrder: ['角色'], routes: { 角色: { outputFolder: '角色' } } },
    recordsBySheet: new Map([['角色', [{ ...formal, assetId: 'CHAR-001-EP1-S01' }]]]),
    promptTemplates: { 角色: '' }, routeFingerprints: new Map([['角色', hash('route')]]), safeFilePart: (name) => name,
    resolveOutputFolder: (folder) => join(root, '输出/资产图', folder) };
  const missingQueue = await buildImageQueueItems(queueInput);
  assert.equal(missingQueue.items.length, 0);
  assert.deepEqual(missingQueue.skippedAdopted, [{ assetId: 'CHAR-001-EP1-S01', imageId }]);
  assert.equal((await buildImageQueueItems({ ...queueInput,
    frozenCandidateKeys: ['角色:CHAR-001-EP1-S01'] })).items.length, 1, 'newly adopted images cannot shrink an already frozen batch');
  const rebuildQueue = await buildImageQueueItems({ ...queueInput,
    selectedBuiltinBatch: { enabledSheets: [], completionPolicy: 'rebuild', confirmedAt: '2026-09-07T00:00:00.000Z' } });
  assert.equal(rebuildQueue.items.length, 1);
  assert.equal(rebuildQueue.items[0].productionNotes, formal.productionNotes);
  assert.match(rebuildQueue.items[0].outputPath, /小明--[a-f0-9]+\/小明--[a-f0-9]+\/重建版本/u);
  const nextPath = '输出/资产图/角色/CHAR-001-EP1-S01_小明_返修.png';
  await writeFile(join(root, nextPath), PNG2);
  const nextId = `img-${hash('migration-revision')}`;
  let revisionRequest;
  const revisions = createGalleryRevisionService({ galleryService: gallery,
    resolveProjectRoot: async () => root, materializeProjectRuntime: async () => {},
    enqueueBatch: async ({ batchId, requests }) => {
      [revisionRequest] = requests;
      return { batchId, items: [{ ...revisionRequest, imageId: nextId }] };
    }, preparePromptRedraw: async () => ({}), settlePreparation: async () => {} });
  for (const mode of ['image_edit', 'prompt_redraw']) {
    await revisions.createBatch({ projectId: 'migrate', imageIds: [imageId], instruction: '修正服装', mode });
    assert.equal(revisionRequest.assetId, 'CHAR-001-EP1-S01');
    assert.equal(revisionRequest.assetKey, 'characters:CHAR-001-EP1-S01');
  }
  await gallery.registerReceipt({ projectId: 'migrate', receipt: { ...asset,
    assetId: revisionRequest.assetId, assetKey: revisionRequest.assetKey,
    imageId: nextId, sourcePath: nextPath, backend: 'builtin', status: 'pending', parentImageId: imageId } });
  await gallery.setCurrent({ projectId: 'migrate', imageId: nextId, operationId: hash('migration-adopt').slice(0, 32) });
  assert.deepEqual(await readFile(join(root, migrationPlan.images[0].to)), PNG2);
  // The alias authorizes a rename of the same object, never a same-byte replacement.
  await gallery.setCurrent({ projectId: 'migrate', imageId, operationId: hash('migration-return').slice(0, 32) });
  const output = join(root, migrationPlan.images[0].to);
  await writeFile(`${output}.external`, PNG);
  await unlink(output);
  await rename(`${output}.external`, output);
  await assert.rejects(gallery.setCurrent({ projectId: 'migrate', imageId: nextId,
    operationId: hash('migration-external-conflict').slice(0, 32) }), { code: 'GALLERY_CURRENT_OUTPUT_CONFLICT' });
  assert.deepEqual(await readFile(output), PNG);
});

test('old temporary images remain readable references and cannot become an adopted target', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'series-reference-only-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const gallery = createGalleryService({ resolveProjectRoot: async () => root });
  const assetId = 'CHAR-001-EP1';
  await writeJson(join(root, 'cache/screenplay/正式资产.json'), createCurrentFormalAssetsDocument([{
    assetId, category: 'characters', assetName: '小明（礼服）', scriptSetting: '', productionNotes: '礼服', sourceOrder: 1, appearanceCount: 1 }]));
  await writeJson(join(root, 'cache/screenplay/asset-identity-usage.json'), { version: 1, assets: [{
    assetId, category: 'characters', assetName: '小明（礼服）', internalAssetId: 'formal', internalEntityId: 'ming', entityName: '小明', isDefault: false, decision: 'new' }] });
  const sourcePath = '输出/资产图/角色/CHAR-001-EP1_小明（礼服）.png';
  await mkdir(join(root, '输出/资产图/角色'), { recursive: true }); await writeFile(join(root, sourcePath), PNG);
  const imageId = `img-${hash('reference-only')}`;
  await gallery.registerReceipt({ projectId: 'reference', receipt: { imageId, assetId, assetName: '小明（礼服）',
    assetType: 'characters', sourcePath, backend: 'imported', status: 'current' } });
  await writeJson(join(root, '.ka/state/series/production.json'), { assets: { [assetId]: { temporaryImageId: imageId } } });
  assert.equal((await gallery.listStyles({ projectId: 'reference' })).styles[0].currentImageId, null);
  const selection = await loadWorkbenchGallerySelection(gallery, 'reference');
  assert.equal(deriveWorkbenchAssetCompletion(selection, [{ assetId, assetType: 'characters' }]).completed, 0);
  const restarted = createGalleryService({ resolveProjectRoot: async () => root });
  assert.equal((await loadWorkbenchGallerySelection(restarted, 'reference')).assets[0].currentImageId, null);
  assert.deepEqual((await gallery.readImage({ projectId: 'reference', imageId })).bytes, PNG);
  await assert.rejects(gallery.setCurrent({ projectId: 'reference', imageId, operationId: hash('reject-reference').slice(0, 32) }), { code: 'GALLERY_REFERENCE_ONLY' });
});

test('S01 primary is automatically used in S02/S03 without history; source change only signals update', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'series-production-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const library = new SeriesAssetLibrary(root);
  const series = await library.create('测试剧');
  const projects = [1, 2, 3].map((n) => ({ projectId: `season-${n}`, projectRoot: join(root, 'projects', `season-${n}`),
    seriesAssets: { enabled: true, seriesId: series.seriesId, seasonNumber: n } }));
  const gallery = createGalleryService({ resolveProjectRoot: async (id) => projects.find((p) => p.projectId === id).projectRoot });
  const workspace = { workspaceRoot: root, listProjects: async () => projects,
    getProject: async (id) => projects.find((p) => p.projectId === id) };
  let interruptImport = true;
  let interruptCurrent = false;
  const service = createSeriesProductionService({ workspace, galleryService: { ...gallery,
    registerReceipt: async (input) => {
      const result = await gallery.registerReceipt(input);
      if (input.projectId === 'season-2' && interruptImport) {
        interruptImport = false;
        throw new Error('simulated interruption after durable receipt');
      }
      return result;
    },
    setCurrent: async (input) => {
      const result = await gallery.setCurrent(input);
      if (input.projectId === 'season-2' && interruptCurrent) {
        interruptCurrent = false;
        throw new Error('simulated interruption after durable current');
      }
      return result;
    }
  } });
  const id = 'CHAR-001-EP1-S01';
  const asset = { assetId: id, assetName: '小明（默认形态）', category: 'characters', scriptSetting: '小明常服',
    productionNotes: '已定稿常服', sourceOrder: 1, appearanceCount: 1 };
  const entityId = `entity-${hash('season-1\0person')}`;
  const visualId = `visual-${hash('season-1\0form')}`;
  for (const [index, project] of projects.entries()) {
    await mkdir(project.projectRoot, { recursive: true });
    await writeJson(join(project.projectRoot, 'cache/screenplay/正式资产.json'), createCurrentFormalAssetsDocument([asset]));
    await writeJson(join(project.projectRoot, 'cache/screenplay/series-usage.json'), {
      version: 1, settings: project.seriesAssets, sourceFingerprint: hash(project.projectId), pending: [],
      assets: [{ ...asset, internalEntityId: 'person', internalAssetId: 'form', entityName: '小明',
        sourceAssetId: id, isDefault: true, decision: index ? 'reuse' : 'new',
        historicalEntityId: index ? entityId : '', visualId: index ? visualId : '', referenceVisualId: '' }] });
  }
  await service.sync(projects[0].projectId);
  const waiting = await service.sync(projects[1].projectId);
  assert.equal(waiting.assets[0].status, 'waiting_source');
  assert.equal(waiting.assets[0].missingImage, 'source');
  assert.equal(waiting.assets[0].hasGalleryEntry, false);
  const sourcePath = `输出/资产图/角色/${id}_小明（默认形态）.png`;
  await mkdir(join(projects[0].projectRoot, '输出/资产图/角色'), { recursive: true });
  await writeFile(join(projects[0].projectRoot, sourcePath), PNG);
  await gallery.registerReceipt({ projectId: projects[0].projectId, receipt: { ...asset, assetType: 'characters',
    imageId: `img-${hash('source')}`, sourcePath, status: 'current', backend: 'builtin' } });
  await service.syncAll();
  const recovered = await createSeriesProductionService({ workspace, galleryService: gallery }).sync('season-2');
  assert.equal(recovered.assets[0].sourceProjectId, 'season-1');
  assert.equal(recovered.assets[0].contentSha256, hash(PNG));
  assert.equal(recovered.assets[0].pendingImport, null);
  for (const project of projects.slice(1)) {
    const view = await gallery.list({ projectId: project.projectId });
    assert.equal(view.assets.length, 1);
    assert.equal(view.assets[0].assetId, id);
    assert.equal(view.assets[0].versions.length, 1);
    assert.equal(view.assets[0].versions[0].originKind, 'cross_season');
    assert.deepEqual((await gallery.readImage({ projectId: project.projectId, imageId: view.assets[0].currentImageId })).bytes, PNG);
  }
  await service.syncAll();
  assert.equal((await gallery.list({ projectId: 'season-2' })).assets[0].versions.length, 1);
  const nextPath = `输出/资产图/角色/${id}_小明_返修.png`;
  await writeFile(join(projects[0].projectRoot, nextPath), PNG2);
  const nextId = `img-${hash('next')}`;
  await gallery.registerReceipt({ projectId: 'season-1', receipt: { ...asset, assetType: 'characters', imageId: nextId,
    sourcePath: nextPath, status: 'pending', backend: 'builtin', parentImageId: `img-${hash('source')}` } });
  await gallery.setCurrent({ projectId: 'season-1', imageId: nextId, operationId: hash('adopt').slice(0, 32) });
  await service.syncAll();
  const state = await service.sync('season-2');
  assert.equal(state.assets[0].sourceUpdated, true);
  assert.equal((await gallery.list({ projectId: 'season-2' })).assets[0].versions.length, 1);
  const accepted = await service.sync('season-2', { acceptAssetId: id });
  assert.equal(accepted.assets[0].sourceUpdated, false);
  const receiptRoot = join(projects[1].projectRoot, '.ka/state/gallery/receipts');
  const immutable = new Map();
  for (const version of (await gallery.list({ projectId: 'season-2' })).assets[0].versions) {
    immutable.set(version.imageId, await readFile(join(receiptRoot, `${version.imageId}.json`)));
  }
  // Repeated A/B adoption is a new import, while a restart replays that same import.
  for (const [index, sourceImageId] of [`img-${hash('source')}`, nextId, `img-${hash('source')}`, nextId].entries()) {
    await gallery.setCurrent({ projectId: 'season-1', imageId: sourceImageId,
      operationId: hash(`readopt-${index}`).slice(0, 32) });
    await service.sync('season-1');
    interruptImport = index % 2 === 0;
    interruptCurrent = !interruptImport;
    await assert.rejects(service.sync('season-2', { acceptAssetId: id }), /simulated interruption after durable (receipt|current)/u);
    const pending = JSON.parse(await readFile(join(projects[1].projectRoot, '.ka/state/series/production.json'), 'utf8'));
    const importId = pending.assets[id].pendingImport.imageId;
    assert.equal(immutable.has(importId), false);
    const restarted = createSeriesProductionService({ workspace, galleryService: gallery });
    const resumed = await restarted.sync('season-2');
    assert.equal(resumed.assets[0].imageId, importId);
    assert.equal(resumed.assets[0].pendingImport, null);
    await restarted.sync('season-2');
    const view = (await gallery.list({ projectId: 'season-2' })).assets[0];
    assert.equal(view.currentImageId, importId);
    assert.equal(view.versions.length, immutable.size + 1);
    assert.deepEqual((await gallery.readImage({ projectId: 'season-2', imageId: importId })).bytes, index % 2 ? PNG2 : PNG);
    for (const [imageId, bytes] of immutable) assert.deepEqual(await readFile(join(receiptRoot, `${imageId}.json`)), bytes);
    immutable.set(importId, await readFile(join(receiptRoot, `${importId}.json`)));
  }
  await rm(join(projects[0].projectRoot, '输出'), { recursive: true });
  assert.deepEqual((await gallery.readImage({ projectId: 'season-2', imageId: accepted.assets[0].imageId })).bytes, PNG2);
  const third = (await gallery.list({ projectId: 'season-3' })).assets[0];
  assert.deepEqual((await gallery.readImage({ projectId: 'season-3', imageId: third.currentImageId })).bytes, PNG);
  assert.equal((await service.sync('season-1')).assets[0].missingImage, null);
  await gallery.deleteImages({ projectId: 'season-1', imageId: nextId, scope: 'asset' });
  const missingSource = (await service.sync('season-1')).assets[0];
  assert.equal(missingSource.missingImage, 'local');
  assert.equal((await library.read(series.seriesId)).visuals.find((v) => v.visualId === visualId).currentImageMissing, true);
  assert.equal((await service.sync('season-2')).assets[0].missingImage, null);
  assert.equal((await service.sync('season-3')).assets[0].missingImage, null);
  await gallery.deleteImages({ projectId: 'season-3', imageId: third.currentImageId, scope: 'asset' });
  await service.prepareGeneration('season-3');
  const missingCopy = (await service.sync('season-3')).assets[0];
  assert.equal(missingCopy.missingImage, 'local');
  assert.equal(missingCopy.hasGalleryEntry, false);
  assert.equal((await gallery.list({ projectId: 'season-3' })).assets.length, 0);
  const fourth = { ...projects[2], projectId: 'season-4', projectRoot: join(root, 'projects', 'season-4'),
    seriesAssets: { ...projects[2].seriesAssets, seasonNumber: 4 } };
  projects.push(fourth);
  const fourthUsage = JSON.parse(await readFile(join(projects[2].projectRoot, 'cache/screenplay/series-usage.json'), 'utf8'));
  await writeJson(join(fourth.projectRoot, 'cache/screenplay/series-usage.json'), {
    ...fourthUsage, settings: fourth.seriesAssets, sourceFingerprint: hash('season-4') });
  await service.prepareGeneration('season-4');
  assert.equal((await service.sync('season-4')).assets[0].missingImage, 'source');
  assert.equal((await gallery.list({ projectId: 'season-4' })).assets.length, 0);
});

test('formal new visual uses immutable reference in normal production without temporary main or revision task', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'season-new-visual-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const library = new SeriesAssetLibrary(root);
  const series = await library.create('换装测试');
  const projects = [1, 2, 3].map((n) => ({ projectId: `s${n}`, projectRoot: join(root, 'projects', `s${n}`),
    seriesAssets: { enabled: true, seriesId: series.seriesId, seasonNumber: n } }));
  const workspace = { workspaceRoot: root, listProjects: async () => projects, getProject: async (id) => projects.find((p) => p.projectId === id) };
  const realGallery = createGalleryService({ resolveProjectRoot: async (id) => (await workspace.getProject(id)).projectRoot });
  const calls = [];
  let batchStatus = { status: 'active', pending: 1, failed: 0 };
  let redispatches = 0;
  const service = createSeriesProductionService({ workspace, galleryService: realGallery, galleryRevisionService: {
    createBatch: async (input) => { calls.push(input); return { batchId: 'batch-test' }; },
    getBatchStatus: async () => batchStatus,
    redispatchBatch: async () => { redispatches++; batchStatus = { status: 'active', pending: 1, failed: 0 }; }
  } });
  const sourceId = 'CHAR-001-EP1-S01', newId = 'CHAR-002-EP3-S02';
  const entityId = `entity-${hash('s1\0person')}`, sourceVisual = `visual-${hash('s1\0base')}`;
  const newVisual = `visual-${hash('s2\0costume')}`;
  const base = { category: 'characters', assetName: '小明', scriptSetting: '小明常服', productionNotes: '定稿常服', sourceOrder: 1, appearanceCount: 1 };
  const writeUsage = async (n, asset, relation) => {
    const project = projects[n - 1];
    await writeJson(join(project.projectRoot, 'cache/screenplay/正式资产.json'), createCurrentFormalAssetsDocument([asset]));
    await writeJson(join(project.projectRoot, 'cache/screenplay/series-usage.json'), { version: 1,
      settings: project.seriesAssets, sourceFingerprint: hash(project.projectId), assets: [{ ...asset,
        internalEntityId: 'person', internalAssetId: n === 1 ? 'base' : 'costume', entityName: '小明',
        isDefault: n === 1, ...relation }], pending: [] });
  };
  await writeUsage(1, { ...base, assetId: sourceId }, { decision: 'new', visualId: '', referenceVisualId: '' });
  const sourcePath = `输出/资产图/角色/${sourceId}_小明.png`;
  await mkdir(join(projects[0].projectRoot, '输出/资产图/角色'), { recursive: true });
  await writeFile(join(projects[0].projectRoot, sourcePath), PNG);
  await realGallery.registerReceipt({ projectId: 's1', receipt: { ...base, assetId: sourceId, assetType: 'characters',
    imageId: `img-${hash('costume-base')}`, sourcePath, backend: 'builtin', status: 'current' } });
  await service.sync('s1');
  await writeUsage(2, { ...base, assetId: newId, assetName: '小明（礼服）', productionNotes: '保持面貌，换黑色礼服' },
    { decision: 'new', historicalEntityId: entityId, visualId: '', referenceVisualId: sourceVisual });
  await service.assertApiGenerationReady('s2');
  await service.prepareGeneration('s2');
  const queueInput = { skillRoot: projects[1].projectRoot, externalAssetSource: true,
    config: { sheetOrder: ['角色'], routes: { 角色: { outputFolder: '角色' } } },
    recordsBySheet: new Map([['角色', [{ ...base, assetId: newId, assetName: '小明（礼服）', productionNotes: '保持面貌，换黑色礼服' }]]]),
    promptTemplates: { 角色: '' }, routeFingerprints: new Map([['角色', hash('route')]]), safeFilePart: (name) => name,
    resolveOutputFolder: (folder) => join(projects[1].projectRoot, '输出/资产图', folder) };
  for (const completionPolicy of ['missing', 'rebuild']) {
    const queue = await buildImageQueueItems({ ...queueInput,
      selectedBuiltinBatch: { enabledSheets: [], completionPolicy, confirmedAt: '2026-09-07T00:00:00.000Z' } });
    assert.equal(queue.items.length, 1);
    assert.deepEqual(queue.skippedDerivations, []);
    assert.equal(queue.items[0].formalReference.visualId, sourceVisual);
    assert.equal(queue.items[0].formalReference.sha256, hash(PNG));
    assert.deepEqual(queue.items[0].references, [queue.items[0].formalReference.path]);
    assert.deepEqual(await readFile(join(projects[1].projectRoot, queue.items[0].references[0])), PNG);
    assert.match(queue.items[0].prompt, /换黑色礼服[\s\S]*参考图不是目标成品/u);
  }
  const sharedPath = join(await library.path(series.seriesId), 'images', `${hash(PNG)}.png`);
  await rm(sharedPath);
  await service.prepareGeneration('s2');
  assert.equal((await service.sync('s2')).assets[0].missingImage, 'source');
  const waiting = await buildImageQueueItems(queueInput);
  assert.equal(waiting.items.length, 0);
  assert.deepEqual(waiting.skippedMissingSources, [{ assetId: newId, reason: 'waiting_formal_reference' }]);
  assert.equal(calls.length, 0);
  assert.equal((await realGallery.list({ projectId: 's2' })).assets.length, 0);
  await writeFile(sharedPath, PNG);
  let state = (await service.sync('s2')).assets[0];
  assert.equal(state.status, 'ready_for_generation');
  assert.equal((await library.read(series.seriesId)).visuals.find((v) => v.visualId === newVisual).currentImage, undefined);
  await service.prepareGeneration('s2');
  await service.prepareGeneration('s2');
  assert.equal(calls.length, 0);
  assert.equal(redispatches, 0);
  assert.equal((await realGallery.list({ projectId: 's2' })).assets.length, 0);
  const resultId = `img-${hash('costume-result')}`;
  const resultPath = `输出/资产图/角色/${newId}_小明_返修.png`;
  await mkdir(join(projects[1].projectRoot, '输出/资产图/角色'), { recursive: true });
  await writeFile(join(projects[1].projectRoot, resultPath), PNG2);
  await realGallery.registerReceipt({ projectId: 's2', receipt: { ...base, assetId: newId, assetType: 'characters',
    imageId: resultId, sourcePath: resultPath, backend: 'builtin', status: 'current' } });
  assert.equal((await service.sync('s2')).assets[0].status, 'final');
  await service.assertApiGenerationReady('s2');
  assert.equal((await library.read(series.seriesId)).visuals.find((v) => v.visualId === newVisual).provisional, false);
  const originalMain = (await realGallery.list({ projectId: 's2' })).assets[0].currentImageId;
  const remake = (await buildImageQueueItems({ ...queueInput,
    selectedBuiltinBatch: { enabledSheets: [], completionPolicy: 'rebuild', confirmedAt: '2026-09-08T00:00:00.000Z' } })).items[0];
  assert.match(remake.outputPath, /重建版本/u);
  await mkdir(join(projects[1].projectRoot, remake.outputPath, '..'), { recursive: true });
  await writeFile(join(projects[1].projectRoot, remake.outputPath), PNG);
  const remakeReceipt = makeGenerationGalleryReceipt({ item: remake,
    outputSnapshot: { path: remake.outputPath, size: PNG.length, sha256: hash(PNG), width: 1, height: 1, mtimeMs: Date.now() },
    usedPrompt: remake.prompt, backend: 'builtin', generationIdentity: '44444444-4444-4444-8444-444444444444' });
  await realGallery.registerReceipt({ projectId: 's2', receipt: remakeReceipt });
  const remade = (await realGallery.list({ projectId: 's2' })).assets[0];
  assert.equal(remade.currentImageId, originalMain, 'an existing adopted primary is retained until candidate adoption');
  assert.equal(remade.versions.length, 2);
  // A new reference resolution must preserve both current and candidate history.
  const usagePath = join(projects[1].projectRoot, 'cache/screenplay/series-usage.json');
  const editedUsage = JSON.parse(await readFile(usagePath, 'utf8'));
  editedUsage.assets[0].referenceVisualId = '';
  await writeJson(usagePath, editedUsage);
  await service.sync('s2');
  assert.equal((await realGallery.list({ projectId: 's2' })).assets[0].versions.length, 2);
  await writeUsage(3, { ...base, assetId: newId, assetName: '小明（礼服）' },
    { decision: 'reuse', historicalEntityId: entityId, visualId: newVisual, referenceVisualId: '' });
  const third = (await service.sync('s3')).assets[0];
  assert.equal(third.status, 'reused');
  assert.deepEqual((await realGallery.readImage({ projectId: 's3', imageId: third.imageId })).bytes, PNG2);
  assert.equal((await realGallery.list({ projectId: 's3' })).assets[0].versions.length, 1);
});
