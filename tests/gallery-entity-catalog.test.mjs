import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGalleryService } from '../src/server/gallery-service.mjs';
import { writeCurrentFormalAssets, readCurrentFormalAssets } from '../src/server/screenplay-pipeline/current-formal-assets.mjs';
import { ensureCurrentProjectLayoutV4 } from '../src/server/project-storage/current-project-layout.mjs';
import { Readable } from 'node:stream';
import { createGalleryApiRouteHandler } from '../src/server/routes/api/gallery-api-routes.mjs';
import * as http from '../src/server/server-http.mjs';
import { GalleryAdapter } from '../src/ui/services/gallery-adapter.mjs';

const fixture = async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gallery-entity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await ensureCurrentProjectLayoutV4(root);
  const assets = ['校服', '礼服', '校服'].map((form, index) => ({
    assetId: `CHAR-00${index + 1}-EP1`, category: 'characters', assetName: `小明（${form}）`,
    productionNotes: `已采用制作说明 ${index + 1}`, scriptSetting: '剧本原文', appearanceCount: 1, sourceOrder: index + 1
  }));
  await writeCurrentFormalAssets(root, { expectedSha256: null, operationId: 'publish', assets });
  const usage = { version: 1, sourceFingerprint: 'a'.repeat(64), assets: assets.map((asset, index) => ({
    ...asset, internalAssetId: `form-${index}`, internalEntityId: index < 2 ? 'person-a' : 'person-b',
    entityName: '小明', isDefault: index !== 1, decision: 'new', reason: '剧本明确日常穿校服'
  })) };
  const usagePath = join(root, 'cache/screenplay/asset-identity-usage.json');
  await mkdir(join(root, 'cache/screenplay'), { recursive: true });
  await writeFile(usagePath, JSON.stringify(usage));
  const options = { resolveProjectRoot: async () => root };
  return { root, assets, usage, usagePath, options, gallery: createGalleryService(options) };
};

test('ordinary internal project exposes confirmed entities and independent styles before images without an Excel round trip', async (t) => {
  const f = await fixture(t);
  const { styles } = await f.gallery.listStyles({ projectId: 'p' });
  assert.equal(styles.length, 3);
  assert.deepEqual(styles.map((style) => style.name), ['校服', '礼服', '校服']);
  assert.equal(styles[0].entityId, styles[1].entityId);
  assert.notEqual(styles[0].entityId, styles[2].entityId, 'same display name does not merge confirmed different people');
  assert.equal(styles[0].entity.name, '小明');
  assert.equal(styles[1].entity.defaultStyleId, styles[0].galleryStyleId);
  assert.equal(styles[1].entity.defaultReason, '剧本明确日常穿校服');
  assert.deepEqual(styles.map((style) => style.currentImageId), [null, null, null]);
  assert.equal(styles[0].description, '已采用制作说明 1');
  assert.deepEqual((await createGalleryService(f.options).listStyles({ projectId: 'p' })).styles, styles);
});

test('current project catalog removes unused formal styles while retaining free styles and stable identities', async (t) => {
  const f = await fixture(t);
  const before = (await f.gallery.listStyles({ projectId: 'p' })).styles;
  const free = await f.gallery.registerStyle({ projectId: 'p', style: {
    entityId: before[0].entityId, name: '舞台服', description: '备用设计', assetType: 'characters'
  } });
  const current = await readCurrentFormalAssets(f.root);
  await writeCurrentFormalAssets(f.root, { expectedSha256: current.sha256, operationId: 'republish',
    assets: [{ ...f.assets[0], assetName: '小明（夏季校服）', productionNotes: '人工修正后制作说明' }] });
  const result = (await createGalleryService(f.options).listStyles({ projectId: 'p' })).styles;
  assert.equal(result.length, 2);
  const formal = result.find((style) => style.currentFormalBinding);
  assert.equal(formal.galleryStyleId, before[0].galleryStyleId);
  assert.equal(formal.description, '人工修正后制作说明');
  assert.equal(formal.name, '夏季校服');
  assert.ok(result.some((style) => style.galleryStyleId === free.galleryStyleId));
});

test('gallery adapter reads current style covers and entity grouping from the real API, including imageless styles', async (t) => {
  const f = await fixture(t);
  const handler = createGalleryApiRouteHandler(http);
  const adapter = new GalleryAdapter({ fetchImpl: async (url, init) => {
    const request = Object.assign(Readable.from([]), { method: init.method, url, headers: {} });
    let status;
    let body;
    await handler(request, { writeHead: (value) => { status = value; }, end: (value) => { body = value; } },
      url, { galleryService: f.gallery });
    return { ok: status === 200, json: async () => JSON.parse(body) };
  } });
  const catalog = await adapter.listStyles({ projectId: 'p' });
  assert.equal(catalog.styles.length, 3);
  assert.equal(catalog.styles[0].assetId, 'CHAR-001-EP1');
  assert.equal(catalog.styles[0].currentImageId, null);
  assert.equal(catalog.styles[0].entity.defaultStyleId, catalog.styles[0].galleryStyleId);
});
