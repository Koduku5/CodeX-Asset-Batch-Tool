import assert from 'node:assert/strict';
import { mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import test from 'node:test';

import { createGalleryService } from '../src/server/gallery-service.mjs';
import {
  buildGalleryBrowseProjection,
  galleryBrowseProjectionPath
} from '../src/server/gallery/browse-projection.mjs';
import { galleryBrowseDirtyIntentPath } from '../src/server/gallery/projection-maintenance.mjs';
import { prepareStyleFixture } from './support/gallery-style-fixture.mjs';
import { hash, png, put, revisedPng } from './support/gallery-product-fixture.mjs';

const INTERACTION_ID = '5'.repeat(32);
const eventually = async (read, predicate, attempts = 80) => {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const value = await read();
    if (predicate(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('condition did not become true');
};

const syntheticStyles = (source, count, { stylesPerEntity = 1 } = {}) => (
  Array.from({ length: count }, (_, index) => {
    const suffix = index.toString(16).padStart(32, '0');
    const entityIndex = Math.floor(index / stylesPerEntity);
    const firstStyleIndex = entityIndex * stylesPerEntity;
    const defaultSuffix = firstStyleIndex.toString(16).padStart(32, '0');
    return {
      ...source,
      galleryStyleId: `style-${suffix}`,
      entityId: `entity-${entityIndex.toString().padStart(4, '0')}`,
      entity: {
        ...source.entity,
        entityId: `entity-${entityIndex.toString().padStart(4, '0')}`,
        name: `主体 ${entityIndex.toString().padStart(4, '0')}`,
        defaultStyleId: `style-${defaultSuffix}`
      },
      name: `造型 ${index.toString().padStart(4, '0')}`,
      creationSource: {
        ...source.creationSource,
        galleryStyleId: `style-${suffix}`
      }
    };
  })
);

const storeProjection = async (fixture, styles, projectMode = 'ordinary') => {
  const projection = buildGalleryBrowseProjection({
    projectId: 'p',
    projectMode,
    styles,
    index: { receipts: [], approvedImageIds: [] },
    updatedAt: '2026-09-14T00:00:00.000Z'
  });
  await writeFile(galleryBrowseProjectionPath(fixture.root), JSON.stringify(projection));
  return projection;
};

test('browse projection is a rebuildable, bounded copy while the complete style catalog stays intact', async (t) => {
  const fixture = await prepareStyleFixture(t);
  const businessPaths = [
    '.ka/state/gallery/current.json',
    '.ka/state/gallery/index.json',
    '.ka/state/gallery/styles.json'
  ];
  const readBusinessFiles = () => Promise.all(businessPaths.map(async (relative) => {
    const target = `${fixture.root}/${relative}`;
    return readFile(target).catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error));
  }));

  const rebuilt = await fixture.gallery.rebuildBrowseProjection({
    projectId: 'p',
    interactionId: INTERACTION_ID
  });
  const before = await readBusinessFiles();
  assert.equal(rebuilt.itemCount, 3);
  const raw = await readFile(galleryBrowseProjectionPath(fixture.root), 'utf8');
  const projection = JSON.parse(raw);
  assert.equal(projection.version, 1);
  assert.equal(projection.projectMode, 'ordinary');
  assert.equal(projection.items.length, 3);
  assert.ok(projection.items.every((item) => (
    typeof item.sortKey === 'string'
    && typeof item.searchText === 'string'
    && Number.isSafeInteger(item.versionCount)
    && Number.isSafeInteger(item.pendingReviewCount)
    && item.entity.entityId === item.entityId
  )));
  assert.doesNotMatch(raw, /人工确认的.+外观/u);
  assert.doesNotMatch(raw, /旧图校服说明/u);
  assert.equal(Object.hasOwn(projection.items[0], 'images'), false);
  assert.equal(Object.hasOwn(projection.items[0], 'description'), false);

  const traces = [];
  const forbidden = async () => assert.fail('healthy browse read reached a full-catalog dependency');
  const restarted = createGalleryService({
    resolveProjectRoot: async () => fixture.root,
    dependencies: {
      loadReceipts: forbidden,
      buildAndStoreIndex: forbidden,
      scanHistoricalImages: forbidden,
      readVerifiedPng: forbidden,
      onBrowseTrace: async (trace) => traces.push(trace)
    }
  });
  const page = await restarted.listBrowse({
    projectId: 'p',
    types: ['characters'],
    query: '小明',
    limit: 48,
    offset: 0,
    interactionId: INTERACTION_ID
  });
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].currentImageId, fixture.imageId);
  assert.equal(page.page.total, 1);
  assert.equal(page.generation, rebuilt.generation);
  assert.deepEqual(traces.map((trace) => ({
    recursiveDirectoryScanCount: trace.recursiveDirectoryScanCount,
    seasonRebuildCount: trace.seasonRebuildCount,
    modelCallCount: trace.modelCallCount,
    productionNoteGenerationCount: trace.productionNoteGenerationCount,
    originalImageReadCount: trace.originalImageReadCount,
    imageEncodeTaskCount: trace.imageEncodeTaskCount,
    jsonReads: trace.fileOperations.readFile
  })), [{
    recursiveDirectoryScanCount: 0,
    seasonRebuildCount: 0,
    modelCallCount: 0,
    productionNoteGenerationCount: 0,
    originalImageReadCount: 0,
    imageEncodeTaskCount: 0,
    jsonReads: 1
  }]);
  assert.equal((await restarted.listStyles({ projectId: 'p' })).styles.length, 3);
  await fixture.unchanged();

  await unlink(galleryBrowseProjectionPath(fixture.root));
  await assert.rejects(restarted.listBrowse({
    projectId: 'p', limit: 48, offset: 0, interactionId: INTERACTION_ID
  }), { code: 'GALLERY_BROWSE_PROJECTION_MISSING' });
  assert.deepEqual(await readBusinessFiles(), before);
  await fixture.gallery.rebuildBrowseProjection({ projectId: 'p', interactionId: INTERACTION_ID });
  assert.equal((await restarted.listBrowse({
    projectId: 'p', limit: 48, offset: 0, interactionId: INTERACTION_ID
  })).items.length, 1);
  assert.deepEqual(await readBusinessFiles(), before);
  await rm(galleryBrowseProjectionPath(fixture.root), { force: true });
});

test('49, 477, and 999 style catalogs page completely and search the full projection', async (t) => {
  const fixture = await prepareStyleFixture(t);
  await fixture.gallery.rebuildBrowseProjection({ projectId: 'p', interactionId: INTERACTION_ID });
  const catalog = await fixture.gallery.listStyles({ projectId: 'p' });
  const source = catalog.styles.find((style) => style.currentImageId);
  assert.ok(source);
  for (const count of [49, 477, 999]) {
    await storeProjection(fixture, syntheticStyles(source, count));
    const first = await fixture.gallery.listBrowse({
      projectId: 'p', limit: 48, offset: 0, interactionId: INTERACTION_ID
    });
    assert.equal(first.items.length, 48);
    assert.equal(first.page.total, count);
    assert.equal(first.page.nextOffset, 48);
    const finalOffset = Math.floor((count - 1) / 48) * 48;
    const last = await fixture.gallery.listBrowse({
      projectId: 'p', limit: 48, offset: finalOffset,
      expectedGeneration: first.generation, interactionId: INTERACTION_ID
    });
    assert.equal(last.items.length, count - finalOffset);
    assert.equal(last.items.at(-1).name, `造型 ${(count - 1).toString().padStart(4, '0')}`);
    assert.equal(last.page.nextOffset, null);
    assert.equal(last.generation, first.generation);

    const lastOnly = await fixture.gallery.listBrowse({
      projectId: 'p', query: `造型 ${(count - 1).toString().padStart(4, '0')}`,
      limit: 48, offset: 0, interactionId: INTERACTION_ID
    });
    assert.equal(lastOnly.page.total, 1);
    assert.equal(lastOnly.items[0].galleryStyleId, last.items.at(-1).galleryStyleId);
  }

  await assert.rejects(fixture.gallery.listBrowse({
    projectId: 'p', limit: 48, offset: 48, interactionId: INTERACTION_ID
  }), { code: 'INVALID_GALLERY_PAGE' });
  await assert.rejects(fixture.gallery.listBrowse({
    projectId: 'p', limit: 1, offset: 0,
    expectedGeneration: '0'.repeat(64), interactionId: INTERACTION_ID
  }), { code: 'GALLERY_BROWSE_GENERATION_CHANGED' });

  const target = galleryBrowseProjectionPath(fixture.root);
  const corrupt = JSON.parse(await readFile(target, 'utf8'));
  corrupt.items[0].prompt = 'must not enter a browse projection';
  await writeFile(target, JSON.stringify(corrupt));
  await assert.rejects(fixture.gallery.listBrowse({
    projectId: 'p', limit: 1, offset: 0, interactionId: INTERACTION_ID
  }), { code: 'GALLERY_BROWSE_PROJECTION_INVALID' });
  await fixture.unchanged();
});

test('ordinary projects fold every style of the same role using the complete projection', async (t) => {
  const fixture = await prepareStyleFixture(t);
  const catalog = await fixture.gallery.listStyles({ projectId: 'p' });
  const source = catalog.styles.find((style) => style.currentImageId);
  assert.ok(source);
  await storeProjection(fixture, syntheticStyles(source, 49, { stylesPerEntity: 3 }));

  const entities = await fixture.gallery.listBrowse({
    projectId: 'p', view: 'entities', limit: 10, offset: 0,
    interactionId: INTERACTION_ID
  });
  assert.equal(entities.projectMode, 'ordinary');
  assert.equal(entities.page.total, 17);
  assert.equal(entities.items.length, 10);
  assert.ok(entities.items.every((item) => item.entityStyleCount === 3));

  const finalEntities = await fixture.gallery.listBrowse({
    projectId: 'p', view: 'entities', limit: 10, offset: 10,
    expectedGeneration: entities.generation, interactionId: INTERACTION_ID
  });
  assert.equal(finalEntities.items.at(-1).entityStyleCount, 1);
  const finalEntityId = finalEntities.items.at(-1).entityId;
  const styles = await fixture.gallery.listBrowse({
    projectId: 'p', view: 'styles', entityId: finalEntityId,
    limit: 48, offset: 0, interactionId: INTERACTION_ID
  });
  assert.equal(styles.page.total, 1);
  assert.equal(styles.items[0].entityId, finalEntityId);
  assert.equal(styles.items[0].entityStyleCount, null);
  await fixture.unchanged();
});

test('season browse keeps cross-season empty styles while ordinary browse stays project-local', async (t) => {
  const fixture = await prepareStyleFixture(t);
  const catalog = await fixture.gallery.listStyles({ projectId: 'p' });
  const source = catalog.styles.find((style) => style.currentImageId);
  assert.ok(source);
  const emptyCrossSeason = {
    ...source,
    currentImageId: null,
    coverImageId: null,
    images: [],
    creationSource: {
      projectId: 'source-season',
      seasonNumber: 1,
      galleryStyleId: source.galleryStyleId
    }
  };

  await storeProjection(fixture, [emptyCrossSeason], 'ordinary');
  assert.equal((await fixture.gallery.listBrowse({
    projectId: 'p', limit: 48, offset: 0, interactionId: INTERACTION_ID
  })).page.total, 0);

  await storeProjection(fixture, [emptyCrossSeason], 'season');
  const season = await fixture.gallery.listBrowse({
    projectId: 'p', limit: 48, offset: 0, interactionId: INTERACTION_ID
  });
  assert.equal(season.page.total, 1);
  assert.equal(season.items[0].currentImageId, null);
  assert.equal(season.items[0].source.creationProjectId, 'source-season');

  const sourceImage = {
    projectId: 'source-season',
    galleryStyleId: `style-${'d'.repeat(32)}`,
    imageId: `img-${'e'.repeat(64)}`,
    sha256: 'f'.repeat(64)
  };
  const withCurrentSource = {
    ...source,
    images: [{ imageId: source.currentImageId, crossSeasonSource: sourceImage }]
  };
  const translated = await storeProjection(fixture, [withCurrentSource], 'season');
  assert.deepEqual(translated.items[0].source.currentImageSource, sourceImage);
  await fixture.unchanged();
});

test('external binding candidates search and page beyond the first 100 styles', async (t) => {
  const fixture = await prepareStyleFixture(t);
  const catalog = await fixture.gallery.listStyles({ projectId: 'p' });
  const source = catalog.styles.find((style) => style.currentImageId);
  assert.ok(source);
  const styles = syntheticStyles(source, 101).map((style, index) => {
    const externalAssetId = `external-${index.toString(16).padStart(32, '0')}`;
    return {
      ...style,
      assetType: 'external',
      assetId: externalAssetId,
      imageAssetId: externalAssetId,
      name: `外部候选 ${String(index + 1).padStart(3, '0')}`
    };
  });
  await storeProjection(fixture, styles);
  const first = await fixture.gallery.listBrowse({
    projectId: 'p', types: ['external'], view: 'styles',
    limit: 100, offset: 0, interactionId: INTERACTION_ID
  });
  assert.equal(first.items.length, 100);
  assert.equal(first.page.nextOffset, 100);
  const last = await fixture.gallery.listBrowse({
    projectId: 'p', types: ['external'], view: 'styles',
    limit: 100, offset: 100, expectedGeneration: first.generation,
    interactionId: INTERACTION_ID
  });
  assert.equal(last.items[0].assetId, `external-${(100).toString(16).padStart(32, '0')}`);
  const searched = await fixture.gallery.listBrowse({
    projectId: 'p', types: ['external'], view: 'styles',
    query: '外部候选 101', limit: 100, offset: 0,
    interactionId: INTERACTION_ID
  });
  assert.equal(searched.page.total, 1);
  assert.equal(searched.items[0].assetId, last.items[0].assetId);
  await fixture.unchanged();
});

test('committed core mutations publish a fresh browse projection without an explicit rebuild', async (t) => {
  const fixture = await prepareStyleFixture(t);
  const browse = (types) => fixture.gallery.listBrowse({
    projectId: 'p', types, limit: 48, offset: 0, interactionId: INTERACTION_ID
  });
  const first = await fixture.gallery.rebuildBrowseProjection({
    projectId: 'p', interactionId: INTERACTION_ID
  });
  const stalePage = await browse(['characters']);
  const target = (await fixture.gallery.listStyles({ projectId: 'p' })).styles
    .find((style) => style.assetId === 'CHAR-001-EP1');
  assert.ok(target);
  const importId = '8'.repeat(32);
  const stagedPath = '.ka/state/gallery/import-staging/immediate.png';
  await put(fixture.root, stagedPath, png);

  const imported = await fixture.gallery.importExternalImage({
    projectId: 'p', importId, sourceName: '即时外部图.png', normalizedSourcePath: stagedPath
  });
  let external = await browse(['external']);
  assert.equal(external.page.total, 1);
  assert.equal(external.items[0].currentImageId, imported.imageId);
  assert.notEqual(external.generation, first.generation);
  await assert.rejects(fixture.gallery.listBrowse({
    projectId: 'p', types: ['characters'], limit: 48, offset: 0,
    expectedGeneration: stalePage.generation, interactionId: INTERACTION_ID
  }), { code: 'GALLERY_BROWSE_GENERATION_CHANGED' });

  await fixture.gallery.bindExternalAsset({
    projectId: 'p', externalAssetId: `external-${importId}`,
    target: {
      assetKey: 'characters:CHAR-001-EP1', assetType: 'characters',
      assetId: 'CHAR-001-EP1', assetName: target.name
    }
  });
  assert.equal((await browse(['external'])).page.total, 0);
  let characters = await browse(['characters']);
  const bound = characters.items.find((item) => item.assetId === 'CHAR-001-EP1');
  assert.equal(bound.versionCount, 2);
  assert.equal(bound.currentImageId, fixture.imageId);

  await fixture.gallery.setCurrent({
    projectId: 'p', imageId: imported.imageId, operationId: '9'.repeat(32)
  });
  characters = await browse(['characters']);
  assert.equal(characters.items.find((item) => item.assetId === 'CHAR-001-EP1')
    .currentImageId, imported.imageId);

  const deleted = await fixture.gallery.deleteImages({
    projectId: 'p', imageId: imported.imageId, scope: 'single'
  });
  characters = await browse(['characters']);
  assert.equal(characters.items.find((item) => item.assetId === 'CHAR-001-EP1')
    .currentImageId, fixture.imageId);
  assert.equal(characters.items.find((item) => item.assetId === 'CHAR-001-EP1')
    .versionCount, 1);

  await fixture.gallery.restoreTrash({ projectId: 'p', deletionId: deleted.deletionId });
  characters = await browse(['characters']);
  assert.equal(characters.items.find((item) => item.assetId === 'CHAR-001-EP1')
    .versionCount, 2);

  await fixture.gallery.unbindExternalAsset({
    projectId: 'p', externalAssetId: `external-${importId}`
  });
  external = await browse(['external']);
  assert.equal(external.page.total, 1);
  assert.equal(external.items[0].assetId, null);
  assert.equal(external.items[0].imageAssetId, `external-${importId}`);
  const rebuilt = await fixture.gallery.rebuildBrowseProjection({
    projectId: 'p', interactionId: INTERACTION_ID
  });
  assert.equal(rebuilt.generation, external.generation);

  const restarted = createGalleryService({ resolveProjectRoot: async () => fixture.root });
  assert.equal((await restarted.listBrowse({
    projectId: 'p', types: ['external'], limit: 48, offset: 0,
    interactionId: INTERACTION_ID
  })).items[0].currentImageId, imported.imageId);
  await fixture.unchanged();
});

test('projection publication failure cannot turn a committed mutation or its replay into failure', async (t) => {
  const failures = [];
  const fixture = await prepareStyleFixture(t);
  const gallery = createGalleryService({
    resolveProjectRoot: async () => fixture.root,
    dependencies: { onProjectionInvalidationFailure: async (failure) => failures.push(failure) }
  });
  await gallery.rebuildBrowseProjection({ projectId: 'p', interactionId: INTERACTION_ID });
  const projectionPath = galleryBrowseProjectionPath(fixture.root);
  await rm(projectionPath, { force: true });
  await mkdir(projectionPath);
  const importId = 'a'.repeat(32);
  const stagedPath = '.ka/state/gallery/import-staging/replay.png';
  await put(fixture.root, stagedPath, png);

  const committed = await gallery.importExternalImage({
    projectId: 'p', importId, sourceName: '重放修复.png', normalizedSourcePath: stagedPath
  });
  assert.equal(committed.idempotent, false);
  assert.equal(failures.length, 1);

  await rm(projectionPath, { recursive: true, force: true });
  const replay = await gallery.importExternalImage({
    projectId: 'p', importId, sourceName: '重放修复.png', normalizedSourcePath: stagedPath
  });
  assert.equal(replay.idempotent, true);
  assert.ok(failures.length >= 1);
  await gallery.rebuildBrowseProjection({ projectId: 'p', interactionId: INTERACTION_ID });
  const page = await gallery.listBrowse({
    projectId: 'p', types: ['external'], limit: 48, offset: 0,
    interactionId: INTERACTION_ID
  });
  assert.equal(page.items[0].currentImageId, committed.imageId);
  assert.equal(page.page.total, 1);
  await fixture.unchanged();
});

test('dirty intent records affected keys before business mutation and startup recovery is harmless', async (t) => {
  const fixture = await prepareStyleFixture(t);
  await fixture.gallery.rebuildBrowseProjection({ projectId: 'p', interactionId: INTERACTION_ID });
  const imageId = `img-${hash('intent-before-business')}`;
  const sourcePath = '.ka/state/gallery/test-sources/CHAR-777-EP7.png';
  await put(fixture.root, sourcePath, png);
  const crashing = createGalleryService({
    resolveProjectRoot: async () => fixture.root,
    dependencies: {
      projectionMaintenanceFault: async ({ stage }) => {
        if (stage === 'after-intent') throw Object.assign(new Error('simulated exit'), { code: 'TEST_CRASH' });
      }
    }
  });
  await assert.rejects(crashing.registerReceipt({ projectId: 'p', receipt: {
    imageId,
    assetId: 'CHAR-777-EP7',
    assetKey: 'characters:CHAR-777-EP7',
    assetName: '未提交角色',
    assetType: 'characters',
    sourcePath,
    backend: 'builtin',
    prompt: '不会提交',
    promptSource: 'exact',
    inputFingerprint: hash('intent-before-business-input')
  } }), { code: 'TEST_CRASH' });
  const intent = JSON.parse(await readFile(galleryBrowseDirtyIntentPath(fixture.root), 'utf8'));
  assert.deepEqual(intent.affectedAssetKeys, ['characters:CHAR-777-EP7']);
  assert.equal((await crashing.list({ projectId: 'p' })).assets.some((asset) => (
    asset.assetId === 'CHAR-777-EP7'
  )), false);

  const restarted = createGalleryService({ resolveProjectRoot: async () => fixture.root });
  const [recovery] = await restarted.recoverPendingProjectionIntents({ projects: [{ projectId: 'p' }] });
  assert.equal(recovery.status, 'fulfilled');
  await assert.rejects(readFile(galleryBrowseDirtyIntentPath(fixture.root), 'utf8'), { code: 'ENOENT' });
  const page = await restarted.listBrowse({
    projectId: 'p', types: ['characters'], query: '未提交角色', limit: 48, offset: 0,
    interactionId: INTERACTION_ID
  });
  assert.equal(page.page.total, 0);
  await fixture.unchanged();
});

test('committed business result stays successful and the healthy snapshot reports live recovery progress', async (t) => {
  const fixture = await prepareStyleFixture(t);
  await fixture.gallery.rebuildBrowseProjection({ projectId: 'p', interactionId: INTERACTION_ID });
  let releaseMaintenance;
  const maintenanceGate = new Promise((resolve) => { releaseMaintenance = resolve; });
  t.after(() => releaseMaintenance());
  let failedAfterCommit = false;
  const gallery = createGalleryService({
    resolveProjectRoot: async () => fixture.root,
    dependencies: {
      projectionMaintenanceFault: async ({ stage }) => {
        if (stage === 'after-business-commit' && !failedAfterCommit) {
          failedAfterCommit = true;
          throw Object.assign(new Error('simulated projection crash'), { code: 'TEST_CRASH' });
        }
        if (stage === 'before-calibration') await maintenanceGate;
      }
    }
  });
  const importId = 'd'.repeat(32);
  const stagedPath = '.ka/state/gallery/import-staging/committed-sync.png';
  await put(fixture.root, stagedPath, png);
  const committed = await gallery.importExternalImage({
    projectId: 'p', importId, sourceName: '已提交待同步.png', normalizedSourcePath: stagedPath
  });
  assert.equal(committed.idempotent, false);
  const running = await eventually(
    () => gallery.getBrowseMaintenanceStatus({ projectId: 'p' }),
    (status) => status.state === 'running'
  );
  assert.equal(running.phase, 'calibrating');
  const stale = await gallery.listBrowse({
    projectId: 'p', types: ['characters'], limit: 48, offset: 0,
    interactionId: INTERACTION_ID
  });
  assert.equal(stale.sync.status, 'syncing');
  assert.ok(stale.items.length > 0, 'the last healthy snapshot remains displayable');

  releaseMaintenance();
  const ready = await eventually(
    () => gallery.getBrowseMaintenanceStatus({ projectId: 'p' }),
    (status) => status.state === 'ready'
  );
  assert.equal(ready.processed, ready.total);
  const recovered = await gallery.listBrowse({
    projectId: 'p', types: ['external'], query: '已提交待同步', limit: 48, offset: 0,
    interactionId: INTERACTION_ID
  });
  assert.equal(recovered.sync.status, 'ready');
  assert.equal(recovered.items[0].currentImageId, committed.imageId);
  await assert.rejects(readFile(galleryBrowseDirtyIntentPath(fixture.root), 'utf8'), { code: 'ENOENT' });
  await fixture.unchanged();
});

test('recovery after projection publication is idempotent and never duplicates an imported version', async (t) => {
  const fixture = await prepareStyleFixture(t);
  await fixture.gallery.rebuildBrowseProjection({ projectId: 'p', interactionId: INTERACTION_ID });
  let blockMaintenance = true;
  const gallery = createGalleryService({
    resolveProjectRoot: async () => fixture.root,
    dependencies: {
      projectionMaintenanceFault: async ({ stage }) => {
        if (stage === 'after-local-projection-publication') {
          throw Object.assign(new Error('exit before intent clear'), { code: 'TEST_CRASH' });
        }
        if (stage === 'before-calibration' && blockMaintenance) {
          throw Object.assign(new Error('process stopped'), { code: 'TEST_STOPPED' });
        }
      }
    }
  });
  const importId = 'e'.repeat(32);
  const stagedPath = '.ka/state/gallery/import-staging/after-publication.png';
  await put(fixture.root, stagedPath, png);
  const committed = await gallery.importExternalImage({
    projectId: 'p', importId, sourceName: '发布后退出.png', normalizedSourcePath: stagedPath
  });
  assert.equal(committed.idempotent, false);
  await eventually(
    () => gallery.getBrowseMaintenanceStatus({ projectId: 'p' }),
    (status) => status.state === 'failed'
  );
  assert.ok(JSON.parse(await readFile(galleryBrowseDirtyIntentPath(fixture.root), 'utf8')));
  const businessPaths = [
    '.ka/state/gallery/current.json',
    '.ka/state/gallery/index.json',
    '.ka/state/gallery/styles.json'
  ];
  const businessBefore = await Promise.all(businessPaths.map((path) => (
    readFile(`${fixture.root}/${path}`).catch((error) => error.code === 'ENOENT'
      ? null : Promise.reject(error))
  )));
  await writeFile(galleryBrowseProjectionPath(fixture.root), '{ damaged projection');

  blockMaintenance = false;
  const restarted = createGalleryService({ resolveProjectRoot: async () => fixture.root });
  const [recovery] = await restarted.recoverPendingProjectionIntents({ projects: [{ projectId: 'p' }] });
  assert.equal(recovery.status, 'fulfilled');
  assert.deepEqual(await Promise.all(businessPaths.map((path) => (
    readFile(`${fixture.root}/${path}`).catch((error) => error.code === 'ENOENT'
      ? null : Promise.reject(error))
  ))), businessBefore, 'projection recovery cannot rewrite business facts');
  const state = await restarted.list({ projectId: 'p' });
  const imported = state.assets.find((asset) => asset.assetId === `external-${importId}`);
  assert.equal(imported.versionCount, 1);
  assert.equal(imported.currentImageId, committed.imageId);
  const page = await restarted.listBrowse({
    projectId: 'p', types: ['external'], limit: 48, offset: 0,
    interactionId: INTERACTION_ID
  });
  assert.equal(page.page.total, 1);
  assert.equal(page.items[0].versionCount, 1);
  await fixture.unchanged();
});

test('concurrent refresh callers join one maintenance owner and failures retain the old snapshot', async (t) => {
  const fixture = await prepareStyleFixture(t);
  await fixture.gallery.rebuildBrowseProjection({ projectId: 'p', interactionId: INTERACTION_ID });
  let entered = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const joining = createGalleryService({
    resolveProjectRoot: async () => fixture.root,
    dependencies: {
      projectionMaintenanceFault: async ({ stage }) => {
        if (stage !== 'before-calibration') return;
        entered += 1;
        await gate;
      }
    }
  });
  const first = joining.rebuildBrowseProjection({ projectId: 'p', interactionId: '1'.repeat(32) });
  const second = joining.rebuildBrowseProjection({ projectId: 'p', interactionId: '2'.repeat(32) });
  await eventually(async () => entered, (count) => count === 1);
  assert.equal(entered, 1);
  release();
  const [left, right] = await Promise.all([first, second]);
  assert.deepEqual(left, right);
  assert.equal(entered, 1);

  const failing = createGalleryService({
    resolveProjectRoot: async () => fixture.root,
    dependencies: {
      projectionMaintenanceFault: async ({ stage }) => {
        if (stage === 'before-calibration') throw Object.assign(new Error('disk unavailable'), {
          code: 'TEST_MAINTENANCE_FAILED'
        });
      }
    }
  });
  await assert.rejects(failing.rebuildBrowseProjection({
    projectId: 'p', interactionId: '3'.repeat(32)
  }), { code: 'TEST_MAINTENANCE_FAILED' });
  const page = await failing.listBrowse({
    projectId: 'p', types: ['characters'], limit: 48, offset: 0,
    interactionId: INTERACTION_ID
  });
  assert.ok(page.items.length > 0);
  assert.equal(page.sync.status, 'failed');
  assert.equal(page.sync.error.code, 'TEST_MAINTENANCE_FAILED');
  await fixture.unchanged();
});

test('produced images update only their style while new generations appear immediately', async (t) => {
  const fixture = await prepareStyleFixture(t);
  await fixture.gallery.rebuildBrowseProjection({ projectId: 'p', interactionId: INTERACTION_ID });
  const projectionPath = galleryBrowseProjectionPath(fixture.root);
  const before = JSON.parse(await readFile(projectionPath, 'utf8'));
  const active = before.items.find((item) => item.assetId === 'CHAR-001-EP1');
  const unaffected = before.items.find((item) => item.galleryStyleId !== active.galleryStyleId);
  assert.ok(active && unaffected);

  const revisionId = `img-${hash('immediate-produced-revision')}`;
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisionId}.png`;
  await put(fixture.root, revisionPath, revisedPng);
  await fixture.gallery.registerReceipt({ projectId: 'p', receipt: {
    version: 1,
    imageId: revisionId,
    assetId: 'CHAR-001-EP1',
    assetKey: 'characters:CHAR-001-EP1',
    assetName: '小明（校服）',
    assetType: 'characters',
    parentImageId: fixture.imageId,
    backend: 'builtin',
    status: 'pending_review',
    outputPath: revisionPath,
    usedPrompt: '返修完成',
    promptSource: 'exact',
    revisionInstruction: '修正服装细节',
    file: { sha256: hash(revisedPng), size: revisedPng.length, width: 1, height: 1 },
    createdAt: '2026-09-14T01:00:00.000Z'
  } });
  let projected = JSON.parse(await readFile(projectionPath, 'utf8'));
  let changed = projected.items.find((item) => item.galleryStyleId === active.galleryStyleId);
  assert.equal(changed.versionCount, 2);
  assert.equal(changed.pendingReviewCount, 1);
  assert.equal(changed.currentImageId, fixture.imageId);
  assert.deepEqual(
    projected.items.find((item) => item.galleryStyleId === unaffected.galleryStyleId),
    unaffected
  );

  const derivedId = `img-${hash('immediate-produced-derived')}`;
  const derivedPath = `输出/资产图/返修/characters/CHAR-001-EP1/${derivedId}.png`;
  await put(fixture.root, derivedPath, revisedPng);
  await fixture.gallery.registerReceipt({ projectId: 'p', receipt: {
    version: 4,
    kind: 'gallery-image-receipt',
    imageId: derivedId,
    assetKey: 'characters:CHAR-001-EP1',
    assetId: 'CHAR-001-EP1',
    assetName: '小明（校服）',
    assetType: 'characters',
    parentImageId: null,
    derivation: {
      presetId: 'character-turnaround',
      presetVersion: 2,
      presetTitle: '角色三视图',
      outputPurpose: 'turnaround'
    },
    backend: 'builtin',
    originKind: 'derivation',
    prompt: '三视图衍生完成',
    promptSource: 'exact',
    revisionInstruction: '生成角色三视图',
    storedStatus: 'pending',
    imageOwner: {
      version: 1,
      productId: `grp-${hash('immediate-produced-derived-product')}`,
      galleryStyleId: active.galleryStyleId,
      purpose: 'turnaround'
    },
    sourceReference: {
      imageId: fixture.imageId,
      galleryStyleId: active.galleryStyleId,
      productId: `grp-${hash('immediate-produced-derived-source-product')}`,
      sha256: hash(png),
      size: png.length
    },
    inputFingerprint: hash('immediate-produced-derived-input'),
    source: {
      path: derivedPath,
      size: revisedPng.length,
      sha256: hash(revisedPng),
      width: 1,
      height: 1
    },
    createdAt: '2026-09-14T01:01:00.000Z'
  } });
  projected = JSON.parse(await readFile(projectionPath, 'utf8'));
  changed = projected.items.find((item) => item.galleryStyleId === active.galleryStyleId);
  assert.equal(changed.versionCount, 3);
  assert.equal(changed.pendingReviewCount, 1);
  const groups = await fixture.gallery.listImageGroups({
    projectId: 'p', assetId: 'CHAR-001-EP1'
  });
  assert.equal(groups.groups.find((group) => group.purpose === 'turnaround')
    .currentVersionId, derivedId);

  const newImageId = `img-${hash('immediate-produced-new-asset')}`;
  const newPath = '输出/资产图/角色/CHAR-999-EP9_新角色.png';
  await put(fixture.root, newPath, png);
  await fixture.gallery.registerReceipt({ projectId: 'p', receipt: {
    imageId: newImageId,
    assetId: 'CHAR-999-EP9',
    assetKey: 'characters:CHAR-999-EP9',
    assetName: '新角色',
    assetType: 'characters',
    sourcePath: newPath,
    backend: 'builtin',
    prompt: '新角色首次出图',
    promptSource: 'exact',
    inputFingerprint: hash('immediate-produced-new-input')
  } });
  const newCard = await fixture.gallery.listBrowse({
    projectId: 'p', types: ['characters'], query: '新角色', limit: 48, offset: 0,
    interactionId: INTERACTION_ID
  });
  assert.equal(newCard.page.total, 1);
  assert.equal(newCard.items[0].currentImageId, newImageId);
  assert.deepEqual(
    JSON.parse(await readFile(projectionPath, 'utf8')).items
      .find((item) => item.galleryStyleId === unaffected.galleryStyleId),
    unaffected
  );
  await fixture.unchanged();
});

test('series style intake publishes its foreign-source card before an image is available', async (t) => {
  const fixture = await prepareStyleFixture(t, true);
  await mkdir(`${fixture.root}/.ka`, { recursive: true });
  await writeFile(`${fixture.root}/.ka/project.json`, JSON.stringify({
    projectId: 'p', seriesAssets: { enabled: true, seriesId: 'series-a', seasonNumber: 2 }
  }));
  await fixture.gallery.rebuildBrowseProjection({ projectId: 'p', interactionId: INTERACTION_ID });
  const foreignStyleId = `style-${'b'.repeat(32)}`;
  await fixture.gallery.registerSharedStyle({ projectId: 'p', style: {
    galleryStyleId: foreignStyleId,
    entityId: 'foreign-role',
    entityName: '远季角色',
    assetType: 'characters',
    name: '冬装',
    description: '第一季沿用造型',
    creationSource: {
      projectId: 'season-one',
      seasonNumber: 1,
      galleryStyleId: `style-${'c'.repeat(32)}`
    },
    firstFormalBinding: null
  } });
  const page = await fixture.gallery.listBrowse({
    projectId: 'p', types: ['characters'], query: '远季角色', limit: 48, offset: 0,
    interactionId: INTERACTION_ID
  });
  assert.equal(page.projectMode, 'season');
  assert.equal(page.page.total, 1);
  assert.equal(page.items[0].galleryStyleId, foreignStyleId);
  assert.equal(page.items[0].currentImageId, null);
  assert.equal(page.items[0].source.creationProjectId, 'season-one');
  await fixture.unchanged();
});
