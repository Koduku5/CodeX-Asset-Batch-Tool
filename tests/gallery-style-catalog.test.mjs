import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { createGalleryService } from '../src/server/gallery-service.mjs';
import { validateStyleCatalog } from '../src/ui/services/gallery-style-contract.mjs';
import { Readable } from 'node:stream';
import { createGalleryApiRouteHandler } from '../src/server/routes/api/gallery-api-routes.mjs';
import * as http from '../src/server/server-http.mjs';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const hash = (value) => createHash('sha256').update(value).digest('hex');
const put = async (root, path, value) => {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), value);
};
const fixture = async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gallery-style-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = { resolveProjectRoot: async () => root };
  return { root, options, gallery: createGalleryService(options) };
};

test('register independent styles without formal IDs or images and retain creation and first-use provenance on restart', async (t) => {
  const { root, options, gallery } = await fixture(t);
  const formalPath = 'cache/资产清单.json';
  const original = '{"characters":[]}\n';
  await put(root, formalPath, original);
  const first = await gallery.registerStyle({ projectId: 'p', style: {
    entityId: 'entity-hero', name: '礼服', description: '黑色礼服', assetType: 'characters',
    creationSource: { projectId: 'p', seasonNumber: 1 }
  } });
  assert.match(first.galleryStyleId, /^style-[a-f0-9]{32}$/u);
  assert.equal(first.firstFormalBinding, null);
  assert.equal(first.currentImageId, null);
  assert.deepEqual(first.images, []);
  assert.equal(first.creationSource.galleryStyleId, first.galleryStyleId);
  const second = await gallery.registerStyle({ projectId: 'p', style: {
    entityId: 'entity-hero', name: '铠甲', description: '银色铠甲', assetType: 'characters',
    creationSource: { projectId: 'p', seasonNumber: 1 },
    firstFormalBinding: { projectId: 'season2', seasonNumber: 2, assetType: 'characters', assetId: 'CHAR-002-EP1-S02' }
  } });
  assert.notEqual(first.galleryStyleId, second.galleryStyleId);
  assert.equal(second.creationSource.seasonNumber, 1);
  assert.equal(second.firstFormalBinding.seasonNumber, 2);
  const restarted = createGalleryService(options);
  assert.deepEqual((await restarted.listStyles({ projectId: 'p' })).styles, [first, second]);
  assert.deepEqual(await restarted.getStyle({ projectId: 'p', galleryStyleId: first.galleryStyleId }), first);
  assert.deepEqual((await restarted.list({ projectId: 'p' })).assets, []);
  assert.equal(await readFile(join(root, formalPath), 'utf8'), original);
});

const registerImage = async ({ root, gallery }, { seed, assetId = 'CHAR-001-EP1', parentImageId = null,
  assetName = '角色', derivation = null, originKind = parentImageId ? 'revision' : 'generation' }) => {
  const imageId = `img-${hash(seed)}`;
  const sourcePath = parentImageId ? `输出/资产图/返修/角色/${assetId}/${imageId}.png`
    : `输出/资产图/角色/${assetId}_${seed}.png`;
  await put(root, sourcePath, PNG);
  await gallery.registerReceipt({ projectId: 'p', receipt: {
    imageId, assetId, assetKey: `characters:${assetId}`, assetType: 'characters', assetName,
    parentImageId, sourcePath, originKind, backend: 'builtin',
    status: parentImageId ? 'pending' : 'current', prompt: '原提示词', promptSource: 'exact',
    inputFingerprint: hash(`frozen-${seed}`), ...(derivation ? { derivation } : {})
  } });
  return imageId;
};

test('legacy formal versions and external families expose stable identities through binding changes', async (t) => {
  const f = await fixture(t);
  const primaryId = await registerImage(f, { seed: 'primary' });
  const revisionId = await registerImage(f, { seed: 'revision', parentImageId: primaryId });
  const bytes = await readFile(join(f.root, `.ka/state/gallery/receipts/${revisionId}.json`));
  const importId = '0123456789abcdef0123456789abcdef';
  const externalAssetId = `external-${importId}`;
  await put(f.root, '.ka/state/gallery/import-staging/a.png', PNG);
  const external = await f.gallery.importExternalImage({ projectId: 'p', importId, sourceName: 'a.png',
    normalizedSourcePath: '.ka/state/gallery/import-staging/a.png' });
  const initial = (await f.gallery.listStyles({ projectId: 'p' })).styles;
  assert.equal(initial.length, 2);
  const formal = initial.find((style) => style.firstFormalBinding?.assetId === 'CHAR-001-EP1');
  const family = initial.find((style) => style.images.some((image) => image.imageId === external.imageId));
  assert.equal(formal.currentImageId, primaryId);
  assert.equal(formal.images.find((image) => image.imageId === revisionId).parentImageId, primaryId);
  assert.equal(family.firstFormalBinding, null);
  assert.equal(family.currentFormalBinding, null);
  const assertReadableFamily = async (service, style, expectedAssetId) => {
    assert.equal(style.imageAssetId, expectedAssetId);
    const handler = createGalleryApiRouteHandler(http);
    const url = '/api/projects/p/gallery/styles';
    const request = Object.assign(Readable.from([]), { method: 'GET', url, headers: {} });
    let status;
    let body;
    await handler(request, { writeHead: (value) => { status = value; }, end: (value) => { body = value; } },
      url, { galleryService: service });
    assert.equal(status, 200);
    const published = validateStyleCatalog(JSON.parse(body).data).styles
      .find((entry) => entry.galleryStyleId === style.galleryStyleId);
    assert.equal(published.imageAssetId, expectedAssetId, 'the HTTP catalog must retain the image lookup identity');
    assert.equal(published.assetType, style.assetType, 'the HTTP catalog retains the effective display category');
    assert.equal(published.coverImageId, style.coverImageId, 'the HTTP catalog retains a readable family cover');
    const catalog = { version: 1, projectId: 'p', styles: [style] };
    assert.equal(validateStyleCatalog(catalog).styles[0].imageAssetId, expectedAssetId);
    const { imageAssetId, ...legacyStyle } = style;
    assert.equal(validateStyleCatalog({ ...catalog, styles: [legacyStyle] }).styles[0].imageAssetId, undefined);
    for (const invalid of [null, '', 42, 'bad\0id']) {
      assert.throws(() => validateStyleCatalog({ ...catalog, styles: [{ ...style, imageAssetId: invalid }] }),
        { code: 'INVALID_RESPONSE' });
    }
    const page = await service.listVersions({ projectId: 'p', assetId: published.imageAssetId });
    assert.equal(page.assetId, expectedAssetId);
    assert.ok(page.versions.some((version) => version.imageId === external.imageId));
    const groups = await service.listImageGroups({ projectId: 'p', assetId: style.imageAssetId });
    assert.ok(groups.groups.some((group) => group.groupId === style.images.find((image) => image.imageId === external.imageId).groupId));
  };
  assert.equal(family.assetId, null);
  await assert.rejects(f.gallery.listVersions({ projectId: 'p', assetId: family.galleryStyleId }),
    { code: 'GALLERY_ASSET_NOT_FOUND' });
  await assertReadableFamily(f.gallery, family, externalAssetId);
  for (const assetId of ['CHAR-002-EP1', 'CHAR-003-EP1']) {
    const adoptedId = await registerImage(f, { seed: `adopted-${assetId}`, assetId });
    await f.gallery.bindExternalAsset({ projectId: 'p', externalAssetId,
      target: { assetId, assetKey: `characters:${assetId}`, assetType: 'characters', assetName: '绑定角色' } });
    const bound = await f.gallery.getStyle({ projectId: 'p', galleryStyleId: family.galleryStyleId });
    assert.equal(bound.currentFormalBinding.assetId, assetId);
    assert.equal(bound.assetType, 'characters', 'bound imports appear in the formal category filter');
    assert.equal(bound.currentImageId, null, 'a cover must not adopt an unselected imported image');
    assert.equal(bound.coverImageId, external.imageId, 'an unadopted family remains viewable');
    assert.equal((await f.gallery.list({ projectId: 'p' })).assets.find((asset) => asset.assetId === assetId).currentImageId, adoptedId);
    assert.deepEqual(bound.creationSource, family.creationSource);
    assert.equal(bound.firstFormalBinding, null);
    await assertReadableFamily(f.gallery, bound, assetId);
    assert.equal((await f.gallery.list({ projectId: 'p' })).assets.some((asset) => asset.assetId === assetId), true);
  }
  await f.gallery.unbindExternalAsset({ projectId: 'p', externalAssetId });
  const restarted = createGalleryService(f.options);
  assert.deepEqual(await restarted.getStyle({ projectId: 'p', galleryStyleId: family.galleryStyleId }), family);
  await assertReadableFamily(restarted, await restarted.getStyle({ projectId: 'p', galleryStyleId: family.galleryStyleId }), externalAssetId);
  await restarted.setCurrent({ projectId: 'p', imageId: revisionId, operationId: 'abcdef0123456789abcdef0123456789' });
  assert.equal((await restarted.getStyle({ projectId: 'p', galleryStyleId: formal.galleryStyleId })).currentImageId, revisionId);
  assert.deepEqual(await readFile(join(f.root, `.ka/state/gallery/receipts/${revisionId}.json`)), bytes);
});

test('ordinary style reads adapt legacy receipts without writing the compatibility catalog', async (t) => {
  const f = await fixture(t);
  await registerImage(f, { seed: 'pure-read' });
  const target = join(f.root, '.ka/state/gallery/styles.json');
  await assert.rejects(readFile(target), { code: 'ENOENT' });
  assert.equal((await f.gallery.listStyles({ projectId: 'p' })).styles.length, 1);
  await assert.rejects(readFile(target), { code: 'ENOENT' });
  assert.deepEqual(await f.gallery.migrateStyleCatalog({ projectId: 'p' }), {
    version: 1, projectId: 'p', changed: true
  });
  assert.equal(JSON.parse(await readFile(target, 'utf8')).styles.length, 1);
  assert.deepEqual(await f.gallery.migrateStyleCatalog({ projectId: 'p' }), {
    version: 1, projectId: 'p', changed: false
  });
});

test('cross-style reference snapshots stay separate from legacy turnaround and repair version parents', async (t) => {
  const f = await fixture(t);
  const primaryId = await registerImage(f, { seed: 'reference' });
  const derivation = { presetId: 'character-turnaround', presetVersion: 2,
    presetTitle: '角色三视图', outputPurpose: 'turnaround' };
  const turnaroundId = await registerImage(f, { seed: 'turnaround', parentImageId: primaryId,
    derivation, originKind: 'derivation' });
  const repairId = await registerImage(f, { seed: 'repair', parentImageId: turnaroundId, derivation });
  const source = (await f.gallery.listStyles({ projectId: 'p' })).styles[0];
  assert.equal(source.images.length, 3);
  const reference = { projectId: 'p', galleryStyleId: source.galleryStyleId,
    imageId: primaryId, sha256: hash(PNG) };
  const target = await f.gallery.registerStyle({ projectId: 'p', style: {
    entityId: source.entityId, assetType: 'characters', name: '礼服', description: '换黑色礼服',
    sourceReference: reference
  } });
  assert.deepEqual(target.sourceReference, reference);
  assert.equal(target.currentImageId, null);
  assert.deepEqual(target.images, []);
  const byId = new Map(source.images.map((image) => [image.imageId, image]));
  assert.equal(byId.get(turnaroundId).parentImageId, primaryId);
  assert.equal(byId.get(repairId).parentImageId, turnaroundId);
  assert.equal(byId.get(turnaroundId).sourceReference, null);
  assert.deepEqual(byId.get(repairId).derivation, derivation);
  const groups = await f.gallery.listImageGroups({ projectId: 'p', assetId: 'CHAR-001-EP1' });
  assert.equal(groups.groups.find((group) => group.purpose === 'primary').currentVersionId, primaryId);
  assert.equal(groups.groups.find((group) => group.purpose === 'turnaround').currentVersionId, repairId);
  const restarted = createGalleryService(f.options);
  assert.deepEqual((await restarted.getStyle({ projectId: 'p', galleryStyleId: target.galleryStyleId })).sourceReference, reference);
  await assert.rejects(restarted.registerStyle({ projectId: 'p', style: {
    entityId: source.entityId, assetType: 'characters', name: '错误参考',
    sourceReference: { ...reference, sha256: '0'.repeat(64) }
  } }), { code: 'GALLERY_STYLE_REFERENCE_MISMATCH' });
  const deleted = await restarted.deleteImages({ projectId: 'p', imageId: primaryId, scope: 'asset' });
  const withoutReference = await restarted.getStyle({ projectId: 'p', galleryStyleId: target.galleryStyleId });
  assert.deepEqual(withoutReference, target);
  await restarted.restoreTrash({ projectId: 'p', deletionId: deleted.deletionId });
  assert.equal((await restarted.getStyle({ projectId: 'p', galleryStyleId: source.galleryStyleId })).images.length, 3);
});

test('style registration retries are idempotent and reject invalid or conflicting identity data', async (t) => {
  const { gallery, options } = await fixture(t);
  const style = { galleryStyleId: `style-${'a'.repeat(32)}`, entityId: 'entity-a',
    assetType: 'characters', name: '礼服', description: '' };
  const saved = await gallery.registerStyle({ projectId: 'p', style });
  const restarted = createGalleryService(options);
  assert.deepEqual(await restarted.registerStyle({ projectId: 'p', style }), saved);
  await assert.rejects(restarted.registerStyle({ projectId: 'p', style: { ...style, name: '铠甲' } }),
    { code: 'GALLERY_STYLE_CONFLICT' });
  for (const invalid of [
    { firstFormalBinding: { projectId: 'p', seasonNumber: 2, assetType: 'characters', assetId: 'invented' } },
    { creationSource: { projectId: null } },
    { creationSource: { seasonNumber: 0 } },
    { parentImageId: `img-${'a'.repeat(64)}` },
    { legacyAssetKey: 'characters:CHAR-001-EP1' }
  ]) await assert.rejects(restarted.registerStyle({ projectId: 'p', style: { ...style, ...invalid } }),
    { code: 'INVALID_GALLERY_STYLE' });
  assert.equal((await restarted.listStyles({ projectId: 'p' })).styles.length, 1);
});

test('legacy alias projection joins later formal receipts without changing style identity or original binding', async (t) => {
  const f = await fixture(t);
  const originalImageId = await registerImage(f, { seed: 'before-season' });
  const original = (await f.gallery.listStyles({ projectId: 'p' })).styles[0];
  const receiptPath = join(f.root, `.ka/state/gallery/receipts/${originalImageId}.json`);
  const immutable = await readFile(receiptPath);
  await put(f.root, '.ka/state/gallery/asset-aliases.json', JSON.stringify({ version: 1,
    assets: { 'CHAR-001-EP1': 'CHAR-001-EP1-S01' }, paths: {} }));
  const laterImageId = await registerImage(f, { seed: 'after-season', assetId: 'CHAR-001-EP1-S01' });
  const styles = (await createGalleryService(f.options).listStyles({ projectId: 'p' })).styles;
  assert.equal(styles.length, 1);
  assert.equal(styles[0].galleryStyleId, original.galleryStyleId);
  assert.deepEqual(styles[0].creationSource, original.creationSource);
  assert.deepEqual(styles[0].firstFormalBinding, original.firstFormalBinding);
  assert.equal(styles[0].currentFormalBinding.assetId, 'CHAR-001-EP1-S01');
  assert.equal(styles[0].imageAssetId, 'CHAR-001-EP1-S01');
  const page = await f.gallery.listVersions({ projectId: 'p', assetId: styles[0].imageAssetId });
  assert.deepEqual(new Set(page.versions.map((version) => version.imageId)), new Set([originalImageId, laterImageId]));
  assert.ok(styles[0].images.some((image) => image.imageId === laterImageId));
  assert.ok(styles[0].images.some((image) => image.imageId === originalImageId));
  assert.deepEqual(await readFile(receiptPath), immutable);
});

test('all names accepted by the legacy receipt contract remain readable in the style catalog', async (t) => {
  const f = await fixture(t);
  const name = '装'.repeat(341) + 'A'; // Exactly the legacy 1024 UTF-8 byte limit.
  const imageId = await registerImage(f, { seed: 'long-name', assetName: name });
  assert.equal((await f.gallery.list({ projectId: 'p' })).assets[0].assetName, name);
  const legacy = (await f.gallery.listStyles({ projectId: 'p' })).styles[0];
  assert.equal(legacy.name, name);
  assert.ok(legacy.images.some((image) => image.imageId === imageId));
  await f.gallery.registerStyle({ projectId: 'p', style: {
    entityId: 'entity-other', name: '礼服', assetType: 'characters'
  } });
  assert.equal((await createGalleryService(f.options).getStyle({ projectId: 'p',
    galleryStyleId: legacy.galleryStyleId })).name, name);
});

test('legacy receipt identity text is preserved without relaxing new formal binding validation', async (t) => {
  const f = await fixture(t);
  const assetId = 'legacy-custom-id';
  const assetName = '原名称\0保留';
  await registerImage(f, { seed: 'legacy-text', assetId, assetName });
  assert.equal((await f.gallery.list({ projectId: 'p' })).assets[0].assetId, assetId);
  const legacy = (await f.gallery.listStyles({ projectId: 'p' })).styles[0];
  assert.equal(legacy.name, assetName);
  assert.equal(legacy.firstFormalBinding.assetId, assetId);
  await assert.rejects(f.gallery.registerStyle({ projectId: 'p', style: {
    entityId: 'entity-new', name: '新造型', assetType: 'characters',
    firstFormalBinding: { projectId: 'p', seasonNumber: null, assetType: 'characters', assetId }
  } }), { code: 'INVALID_GALLERY_STYLE' });
});
