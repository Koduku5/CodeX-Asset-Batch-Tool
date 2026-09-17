import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createSeriesGalleryService } from '../src/server/series-gallery-service.mjs';
import {
  createSeriesProductionService,
  readProjectScopedSeriesGallery,
} from '../src/server/series-production-service.mjs';
import { createCurrentFormalAssetsDocument } from '../engine/scripts/lib/formal-assets-contract.mjs';
import { validateSeriesStyleCatalog } from '../src/ui/services/gallery-style-contract.mjs';
import { publishSeriesImage } from '../src/server/storage/series-image-publication.mjs';
import { resolveStyleDerivation } from '../src/server/gallery-style-derivation.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const png2 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');
const hash = (value) => createHash('sha256').update(value).digest('hex');
const put = async (path, bytes) => { await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, bytes); };
import { fixture } from './support/series-gallery-fixture.mjs';

test('project-scoped series gallery read synchronizes only its requested season', async () => {
  const calls = [];
  const result = await readProjectScopedSeriesGallery({
    projectId: 'season-a',
    project: { seriesAssets: { enabled: true } },
    syncProject: async (projectId) => { calls.push(`production:${projectId}`); },
    syncGallery: async (projectId) => { calls.push(`gallery:${projectId}`); },
    listGallery: async (projectId) => { calls.push(`list:${projectId}`); return { projectId }; },
  });
  assert.deepEqual(calls, ['production:season-a', 'gallery:season-a', 'list:season-a']);
  assert.deepEqual(result, { projectId: 'season-a' });
  assert.equal(calls.some((call) => /season-[bc]/u.test(call)), false);
});

test('project-scoped series gallery read propagates target failure without stale success', async () => {
  let listed = false;
  await assert.rejects(readProjectScopedSeriesGallery({
    projectId: 'season-a',
    project: { seriesAssets: { enabled: true } },
    syncProject: async () => { throw Object.assign(new Error('season-a sync failed'), { code: 'SYNC_FAILED' }); },
    syncGallery: async () => { throw new Error('must not run'); },
    listGallery: async () => { listed = true; return { projectId: 'season-a' }; },
  }), { code: 'SYNC_FAILED' });
  assert.equal(listed, false);
});

test('series gallery head is project-bound and changes after a related season intake changes', async (t) => {
  const f = await fixture(t);
  const before = await f.service.head('s1');
  await put(join(f.projects[1].projectRoot, '.ka/state/series/gallery.json'), JSON.stringify({
    version: 1,
    seriesId: f.series.seriesId,
    entries: {},
  }));
  const after = await f.service.head('s1');
  assert.equal(before.projectId, 's1');
  assert.match(before.generation, /^[a-f0-9]{64}$/u);
  assert.notEqual(after.generation, before.generation);
});

test('series gallery head changes when current membership season numbering changes', async (t) => {
  const f = await fixture(t);
  await f.service.sync('s1');
  await f.service.take('s2', { action: 'take', galleryStyleId: f.style.galleryStyleId });
  const before = await f.service.head('s1');
  f.projects[1].seriesAssets.seasonNumber = 3;
  const after = await f.service.head('s1');
  const catalog = await f.service.list('s1');
  assert.notEqual(after.generation, before.generation);
  assert.deepEqual(catalog.styles[0].usedSeasons, [
    { projectId: 's1', seasonNumber: 1 },
    { projectId: 's2', seasonNumber: 3 },
  ]);
});

test('series gallery UI polls only the lightweight head while a dialog consumer is active', async () => {
  const source = await readFile(new URL('../src/ui/features/series/use-series-gallery.ts', import.meta.url), 'utf8');
  assert.match(source, /!enabled \|\| !consumerActive \|\| !projectId/u);
  assert.match(source, /request\(projectId, '\/gallery\/head'\)/u);
  assert.match(source, /head\.generation !== catalogGeneration\.current/u);
  assert.doesNotMatch(source, /setInterval\([^\n]*load\(\{ quiet: true \}\)/u);
});

test('free styles publish without formal usage; missing sources wait and ingest once after restart', async (t) => {
  const f = await fixture(t);
  await f.service.sync('s1');
  assert.equal((await f.service.list('s2')).styles.length, 1);
  assert.equal((await f.gallery.listStyles({ projectId: 's2' })).styles.length, 0);
  const waiting = await f.service.take('s2', { action: 'take', galleryStyleId: f.style.galleryStyleId });
  assert.equal(waiting.styles[0].waiting, true);
  const localId = waiting.styles[0].localStyleId;
  assert.notEqual(localId, f.style.galleryStyleId);
  assert.equal((await f.gallery.getStyle({ projectId: 's2', galleryStyleId: localId })).firstFormalBinding, null);
  assert.equal((await f.gallery.list({ projectId: 's2' })).assets.length, 0);
  const sourceId = await f.addImage('s1', f.style, 'source-current');
  await f.service.sync('s1');
  const restarted = createSeriesGalleryService({ workspace: f.workspace, galleryService: f.gallery });
  await restarted.sync('s2'); await restarted.sync('s2');
  const local = await f.gallery.getStyle({ projectId: 's2', galleryStyleId: localId });
  assert.equal(local.images.length, 1);
  assert.notEqual(local.currentImageId, sourceId);
  assert.equal(local.assetId, null);
  assert.equal(local.images[0].crossSeasonSource.imageId, sourceId);
  assert.deepEqual((await f.gallery.readImage({ projectId: 's2', imageId: local.currentImageId })).bytes, png);
  const receipt = JSON.parse(await readFile(join(f.projects[1].projectRoot, '.ka/state/gallery/receipts', `${local.currentImageId}.json`), 'utf8'));
  assert.match(receipt.source.path, /^输出\/资产图\/角色\/[^/]+--[a-f0-9]{16}\/[^/]+--[a-f0-9]{16}\//u);
  const shared = await f.library.read(f.series.seriesId);
  assert.equal(shared.seasons.length, 0);
  assert.equal(shared.visuals.length, 1);
  assert.equal(validateSeriesStyleCatalog(await f.service.list('s2')).styles.length, 1);
  const catalog = validateSeriesStyleCatalog(await f.service.list('s1'));
  assert.deepEqual(catalog.styles[0].usedSeasons, [{projectId:'s1',seasonNumber:1},{projectId:'s2',seasonNumber:2}]);
});

test('reading both series scopes reports usage without taking a style or changing local identity', async (t) => {
  const f = await fixture(t);
  await f.service.sync('s1');
  const before = await f.gallery.listStyles({projectId:'s2'});
  for (const projectId of ['s1', 's2']) {
    const styles = (await f.service.list(projectId)).styles;
    assert.deepEqual(styles[0].usedSeasons, [{projectId:'s1',seasonNumber:1}]);
    assert.equal(styles[0].owned, projectId === 's1');
    if (projectId === 's2') assert.equal(styles[0].localStyleId, null);
  }
  assert.deepEqual(await f.gallery.listStyles({projectId:'s2'}), before);
  const valid = await f.service.list('s2');
  assert.throws(() => validateSeriesStyleCatalog({...valid,styles:[{...valid.styles[0],usedSeasons:[{projectId:'s1',seasonNumber:-1}]}]}), /系列使用季无效/u);
});

test('an older pending series intake keeps its original delivery path through recovery', async (t) => {
  const f = await fixture(t);
  await f.service.sync('s1');
  await f.service.take('s2', { action: 'take', galleryStyleId: f.style.galleryStyleId });
  await f.addImage('s1', f.style, 'legacy-intake-source');
  await f.service.sync('s1');
  const image = (await f.library.read(f.series.seriesId)).visuals[0].currentImage;
  const statePath = join(f.projects[1].projectRoot, '.ka/state/series/gallery.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  const entry = Object.values(state.entries)[0];
  const imageId = `img-${hash('legacy-intake-pending')}`;
  entry.pending = { image, imageId, createdAt: '2026-09-07T00:00:00.000Z' };
  await writeFile(statePath, JSON.stringify(state));
  await f.service.sync('s2');
  const restarted = createSeriesGalleryService({ workspace: f.workspace, galleryService: f.gallery });
  await restarted.sync('s2');
  const receipt = JSON.parse(await readFile(join(f.projects[1].projectRoot, '.ka/state/gallery/receipts', `${imageId}.json`), 'utf8'));
  assert.equal(receipt.source.path, `输出/资产图/跨季接图/${entry.style.galleryStyleId}/${imageId}.png`);
  assert.equal((await f.gallery.getStyle({ projectId: 's2', galleryStyleId: entry.style.galleryStyleId })).currentImageId, imageId);
});

test('reanalysis retains a free visual and formal reuse projects its original creation source once', async (t) => {
  const f = await fixture(t);
  const asset = { assetId: 'CHAR-001-EP1-S01', assetName: '林舟（常服）', category: 'characters',
    productionNotes: '黑色常服', scriptSetting: '常服', sourceOrder: 1, appearanceCount: 1 };
  const row = { ...asset, entityName: '林舟', internalEntityId: 'person', internalAssetId: 'formal',
    isDefault: true, decision: 'new', historicalEntityId: '', visualId: '', referenceVisualId: '' };
  const usage = async (project, rows) => {
    await put(join(project.projectRoot, 'cache/screenplay/正式资产.json'), JSON.stringify(createCurrentFormalAssetsDocument(rows.map(() => asset))));
    await put(join(project.projectRoot, 'cache/screenplay/series-usage.json'), JSON.stringify({ version: 1,
      sourceFingerprint: hash(project.projectId), settings: project.seriesAssets, assets: rows, pending: [] }));
  };
  await usage(f.projects[0], [row]);
  const entityId = `entity-${hash(JSON.stringify(['s1', 'person'])).slice(0, 32)}`;
  const free = await f.gallery.registerStyle({ projectId: 's1', style: {
    entityId, name: '雨衣', description: '同一主体的自由雨衣', assetType: 'characters'
  } });
  const production = createSeriesProductionService({ workspace: f.workspace, galleryService: f.gallery });
  await production.syncAll();
  const published = await f.library.read(f.series.seriesId);
  const formal = published.visuals.find((visual) => visual.sourceAssetId === asset.assetId);
  assert.ok(formal.galleryStyle);
  assert.equal(published.visuals.find((visual) => visual.galleryStyle?.galleryStyleId === free.galleryStyleId).entityId, formal.entityId);
  await usage(f.projects[1], [{ ...row, decision: 'reuse', historicalEntityId: formal.entityId, visualId: formal.visualId }]);
  await production.syncAll();
  const seriesCatalog = await production.gallery.list('s2');
  assert.equal(seriesCatalog.styles.length, 3);
  const reused = seriesCatalog.styles.find((style) => style.galleryStyleId === formal.galleryStyle.galleryStyleId);
  assert.ok(reused.localStyleId);
  const before = await f.gallery.listStyles({ projectId: 's2' });
  assert.equal(before.styles.length, 1);
  assert.equal(before.styles[0].creationSource.projectId, 's1');
  await production.gallery.take('s2', { action: 'take', galleryStyleId: reused.galleryStyleId });
  assert.equal((await f.gallery.listStyles({ projectId: 's2' })).styles.length, 1);
  await usage(f.projects[0], []);
  await production.syncAll();
  const retained = (await f.library.read(f.series.seriesId)).visuals.find((visual) => visual.galleryStyle?.galleryStyleId === f.style.galleryStyleId);
  assert.notEqual(retained.retired, true);
  assert.ok((await production.gallery.list('s2')).styles.some((style) => style.galleryStyleId === f.style.galleryStyleId));
});

test('atomic image publication leaves final path absent on interruption and rejects unrelated files', async (t) => {
  const f = await fixture(t);
  const target = join(f.root, 'atomic/source.png');
  await assert.rejects(publishSeriesImage(f.root, target, png, { beforePublish: async () => { throw new Error('interrupted'); } }), /interrupted/u);
  await assert.rejects(stat(target), { code: 'ENOENT' });
  await publishSeriesImage(f.root, target, png);
  await publishSeriesImage(f.root, target, png);
  assert.deepEqual(await readFile(target), png);
  await assert.rejects(publishSeriesImage(f.root, target, png2), { code: 'EEXIST' });
  assert.deepEqual(await readFile(target), png);
});

test('first formal use keeps an already taken free style and its creation authority', async (t) => {
  const f = await fixture(t);
  await f.addImage('s1', f.style, 'free-first'); await f.service.sync('s1');
  const taken = await f.service.take('s2', { action: 'take', galleryStyleId: f.style.galleryStyleId });
  const localId = taken.styles[0].localStyleId;
  const local = await f.gallery.getStyle({ projectId: 's2', galleryStyleId: localId });
  const data = await f.library.read(f.series.seriesId);
  const visual = data.visuals[0];
  const assetId = 'CHAR-001-EP1-S02';
  visual.sourceAssetId = assetId;
  visual.galleryStyle.firstFormalBinding = { projectId: 's2', seasonNumber: 2, assetType: 'characters', assetId };
  await put(join(await f.library.path(f.series.seriesId), 'library.json'), JSON.stringify(data));
  const asset = { assetId, category: 'characters', assetName: '林舟（礼服）', scriptSetting: '本季原文',
    productionNotes: '本季确认说明', sourceOrder: 1, appearanceCount: 1 };
  await put(join(f.projects[1].projectRoot, 'cache/screenplay/正式资产.json'), JSON.stringify(createCurrentFormalAssetsDocument([asset])));
  await put(join(f.projects[1].projectRoot, 'cache/screenplay/series-usage.json'), JSON.stringify({ version: 1,
    settings: f.projects[1].seriesAssets, sourceFingerprint: hash('free-binding'), pending: [], assets: [{ ...asset,
      entityName: '林舟', internalEntityId: 'person', internalAssetId: 'formal', decision: 'reuse', isDefault: false,
      historicalEntityId: visual.entityId, visualId: visual.visualId,
      creationSource: visual.galleryStyle.creationSource, firstFormalBinding: visual.galleryStyle.firstFormalBinding }] }));
  const production = createSeriesProductionService({ workspace: f.workspace, galleryService: f.gallery });
  await production.syncAll(); await production.syncAll();
  const catalog = await f.gallery.listStyles({ projectId: 's2' });
  assert.equal(catalog.styles.length, 1);
  assert.equal(catalog.styles[0].galleryStyleId, localId);
  assert.equal(catalog.styles[0].currentImageId, local.currentImageId);
  assert.equal(catalog.styles[0].currentFormalBinding.assetId, assetId);
  const source = await f.gallery.getStyle({ projectId: 's1', galleryStyleId: f.style.galleryStyleId });
  assert.equal(source.firstFormalBinding.projectId, 's2');
  assert.equal(source.currentFormalBinding, null);
  const shared = (await f.library.read(f.series.seriesId)).visuals[0];
  assert.notEqual(shared.retired, true);
  assert.equal(shared.sourceProjectId, 's1');
});

test('formal registration after an earlier free design uses the registered entity during production sync', async (t) => {
  const f = await fixture(t);
  const entityId = `entity-${hash(JSON.stringify(['s1', 'person'])).slice(0, 32)}`;
  await f.gallery.registerStyle({ projectId: 's1', style: { entityId, name: '预先设计的雨衣',
    description: '同一主体', assetType: 'characters' } });
  await f.service.sync('s1');
  const asset = { assetId: 'CHAR-001-EP1-S01', assetName: '林舟（常服）', category: 'characters',
    scriptSetting: '常服', productionNotes: '黑色常服', sourceOrder: 1, appearanceCount: 1 };
  await put(join(f.projects[0].projectRoot, 'cache/screenplay/正式资产.json'), JSON.stringify(createCurrentFormalAssetsDocument([asset])));
  await put(join(f.projects[0].projectRoot, 'cache/screenplay/series-usage.json'), JSON.stringify({ version: 1,
    settings: f.projects[0].seriesAssets, sourceFingerprint: hash('formal-after-free'), pending: [], assets: [{ ...asset,
      entityName: '林舟', internalEntityId: 'person', internalAssetId: 'formal', decision: 'new', isDefault: true }] }));
  const production = createSeriesProductionService({ workspace: f.workspace, galleryService: f.gallery });
  const result = await production.sync('s1');
  assert.equal(result.assets.length, 1);
  assert.equal(result.assets[0].assetId, asset.assetId);
  assert.equal((await f.library.read(f.series.seriesId)).visuals.find((visual) => visual.sourceAssetId === asset.assetId).entityId, entityId);
});

test('new designs from an imported reference belong to the creating season', async (t) => {
  const f = await fixture(t);
  await f.addImage('s1', f.style, 'first'); await f.service.sync('s1');
  const taken = await f.service.take('s2', { action: 'take', galleryStyleId: f.style.galleryStyleId });
  const reference = await f.gallery.getStyle({ projectId: 's2', galleryStyleId: taken.styles[0].localStyleId });
  const source = await f.gallery.getRevisionSource({ projectId: 's2', imageId: reference.currentImageId });
  const target = await resolveStyleDerivation({ galleryService: f.gallery, projectId: 's2', batchId: hash('new-armor'), source,
    sourceStyle: reference, target: { kind: 'free', name: '铠甲', description: '本季设计的铠甲', identityInstruction: '保持主体身份' },
    fail: (code) => { throw new Error(code); } });
  const created = await f.gallery.getStyle({ projectId: 's2', galleryStyleId: target.imageOwner.galleryStyleId });
  assert.equal(created.creationSource.projectId, 's2');
  assert.equal(created.creationSource.seasonNumber, 2);
  assert.equal(created.sourceReference.imageId, reference.currentImageId);
  await f.service.sync('s2');
  const published = (await f.library.read(f.series.seriesId)).visuals.find((visual) => visual.galleryStyle?.galleryStyleId === created.galleryStyleId);
  assert.equal(published.sourceSeasonNumber, 2);
});

test('source changes require explicit acceptance; candidates and local repair do not publish upstream', async (t) => {
  const f = await fixture(t);
  await f.addImage('s1', f.style, 'first'); await f.service.sync('s1');
  const taken = await f.service.take('s2', { action: 'take', galleryStyleId: f.style.galleryStyleId });
  const first = taken.styles[0].localImageId;
  const next = await f.addImage('s1', f.style, 'second', png2);
  await f.service.sync('s1');
  assert.equal((await f.service.list('s2')).styles[0].sourceUpdated, false);
  await f.gallery.setCurrent({ projectId: 's1', imageId: next, operationId: hash('adopt-second').slice(0, 32) });
  await f.service.sync('s1'); await f.service.sync('s2');
  const changed = (await f.service.list('s2')).styles[0];
  assert.equal(changed.sourceUpdated, true);
  assert.equal(changed.localImageId, first);
  await assert.rejects(f.service.take('s2', { action: 'accept', galleryStyleId: f.style.galleryStyleId,
    expectedSourceImageId: `img-${hash('stale')}` }), { code: 'SERIES_SOURCE_CHANGED' });
  const request = { action: 'accept', galleryStyleId: f.style.galleryStyleId, expectedSourceImageId: next };
  await f.service.take('s2', request); await f.service.take('s2', request);
  const local = await f.gallery.getStyle({ projectId: 's2', galleryStyleId: changed.localStyleId });
  assert.equal(local.images.length, 2);
  assert.notEqual(local.currentImageId, first);
  assert.deepEqual((await f.gallery.readImage({ projectId: 's2', imageId: local.currentImageId })).bytes, png2);
  const repair = await f.addImage('s2', local, 'local-repair');
  await f.gallery.setCurrent({ projectId: 's2', imageId: repair, operationId: hash('local-adopt').slice(0, 32) });
  await f.service.sync('s2');
  assert.equal((await f.service.list('s2')).styles[0].currentImageId, next);
  assert.equal((await f.service.list('s2')).styles[0].localImageId, repair);
});

test('receipt handoff interruption replays the same intake version', async (t) => {
  const f = await fixture(t);
  await f.addImage('s1', f.style, 'first'); await f.service.sync('s1');
  const failing = createSeriesGalleryService({ workspace: f.workspace, galleryService: { ...f.gallery,
    registerReceipt: async (input) => { await f.gallery.registerReceipt(input); throw new Error('interrupted'); }
  } });
  await assert.rejects(failing.take('s2', { action: 'take', galleryStyleId: f.style.galleryStyleId }), /interrupted/u);
  const pending = JSON.parse(await readFile(join(f.projects[1].projectRoot, '.ka/state/series/gallery.json'), 'utf8'));
  const imageId = Object.values(pending.entries)[0].pending.imageId;
  await f.service.sync('s2'); await f.service.sync('s2');
  const row = (await f.service.list('s2')).styles[0];
  const local = await f.gallery.getStyle({ projectId: 's2', galleryStyleId: row.localStyleId });
  assert.equal(local.currentImageId, imageId);
  assert.equal(local.images.length, 1);
});
