import assert from 'node:assert/strict';
import { readFile, rm, unlink, writeFile } from 'node:fs/promises';
import test from 'node:test';

import { createGalleryService } from '../src/server/gallery-service.mjs';
import {
  buildGalleryBrowseProjection,
  galleryBrowseProjectionPath
} from '../src/server/gallery/browse-projection.mjs';
import { prepareStyleFixture } from './support/gallery-style-fixture.mjs';

const INTERACTION_ID = '5'.repeat(32);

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

test('browse pages require and preserve one projection generation', async (t) => {
  const fixture = await prepareStyleFixture(t);
  await fixture.gallery.rebuildBrowseProjection({ projectId: 'p', interactionId: INTERACTION_ID });
  const catalog = await fixture.gallery.listStyles({ projectId: 'p' });
  const source = catalog.styles.find((style) => style.currentImageId);
  assert.ok(source);
  const styles = Array.from({ length: 49 }, (_, index) => {
    const suffix = index.toString(16).padStart(32, '0');
    return {
      ...source,
      galleryStyleId: `style-${suffix}`,
      entityId: `entity-${index}`,
      entity: {
        ...source.entity,
        entityId: `entity-${index}`,
        name: `主体 ${index.toString().padStart(2, '0')}`,
        defaultStyleId: `style-${suffix}`
      },
      name: `造型 ${index.toString().padStart(2, '0')}`,
      creationSource: {
        ...source.creationSource,
        galleryStyleId: `style-${suffix}`
      }
    };
  });
  const projection = buildGalleryBrowseProjection({
    projectId: 'p',
    styles,
    index: {
      receipts: [],
      approvedImageIds: []
    },
    updatedAt: '2026-09-14T00:00:00.000Z'
  });
  await writeFile(galleryBrowseProjectionPath(fixture.root), JSON.stringify(projection));
  const first = await fixture.gallery.listBrowse({
    projectId: 'p', limit: 48, offset: 0, interactionId: INTERACTION_ID
  });
  assert.equal(first.items.length, 48);
  assert.equal(first.page.nextOffset, 48);
  const second = await fixture.gallery.listBrowse({
    projectId: 'p', limit: 48, offset: 48,
    expectedGeneration: first.generation, interactionId: INTERACTION_ID
  });
  assert.equal(second.items.length, 1);
  assert.equal(second.page.nextOffset, null);
  assert.equal(second.generation, first.generation);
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
