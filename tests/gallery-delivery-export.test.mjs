import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGalleryService } from '../src/server/gallery-service.mjs';
import { exportGalleryDelivery, planGalleryDelivery } from '../src/server/gallery-delivery-export.mjs';
import { png, revisedPng, hash, put } from './support/gallery-product-fixture.mjs';
import { fixture as seriesFixture } from './support/series-gallery-fixture.mjs';
import { makeImageDerivationMetadata } from '../engine/scripts/lib/image-revision/derivation-presets/registry.mjs';

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'gallery-export-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceRoot = join(root, 'source'), destinationRoot = join(root, 'delivery');
  await mkdir(sourceRoot); await mkdir(destinationRoot);
  const galleryService = createGalleryService({ resolveProjectRoot: async () => sourceRoot });
  const register = async ({ id, type = 'characters', name = '小明（校服）', seed = id, parentImageId = null, bytes = png, derivation = null, imageOwner, sourceReference }) => {
    const imageId = `img-${hash(seed)}`;
    const sourcePath = `输出/资产图/${hash(seed)}.png`;
    await put(sourceRoot, sourcePath, bytes);
    await galleryService.registerReceipt({ projectId: 'p', receipt: {
      ...(imageOwner ? { version: 4, imageOwner, sourceReference } : {}),
      imageId, assetId: id, assetKey: `${type}:${id}`, assetType: type, assetName: name, sourcePath,
      parentImageId, backend: 'builtin', originKind: derivation ? 'derivation' : parentImageId ? 'revision' : 'generation',
      status: parentImageId ? 'pending' : 'current', prompt: '原提示词', promptSource: 'exact', inputFingerprint: hash(seed),
      ...(derivation ? { derivation } : {})
    } });
    return imageId;
  };
  return { sourceRoot, destinationRoot, galleryService, register, args: { projectId: 'p', projectName: '交付样例', destinationRoot, galleryService } };
}

test('complete season export uses adopted versions, five categories, bound/unbound external and independent supplements', async (t) => {
  const f = await setup(t);
  const main = await f.register({ id: 'CHAR-050-EP30-S01' });
  await f.register({ id: 'CHAR-050-EP30-S01', seed: 'pending', parentImageId: main, bytes: revisedPng });
  for (const [type, id, name] of [['extras', 'CROWD-001-EP1', '门卫'], ['scenes', 'SCENE-001-EP1', '教室'],
    ['props', 'PROP-001-EP1', '书包'], ['creatures', 'CREATURE-001-EP1', '白鸽']]) await f.register({ type, id, name });
  const style = (await f.galleryService.listStyles({ projectId: 'p' })).styles.find((item) => item.currentImageId === main);
  for (const [index, purpose] of ['三视图', '衣领细节'].entries()) {
    const presetSnapshot = { kind: 'saved-preset', id: `preset-${index}`, version: 1, title: purpose, instruction: '按主图制作', outputPurpose: purpose, aspectRatio: 'auto' };
    const derivation = makeImageDerivationMetadata({ presetSnapshot, outputPurpose: 'supplementary' });
    const imageOwner = { version: 1, productId: `grp-${hash(purpose)}`, galleryStyleId: style.galleryStyleId, purpose: 'supplementary' };
    const sourceReference = { imageId: main, galleryStyleId: style.galleryStyleId, productId: style.images[0].groupId, sha256: hash(png), size: png.length };
    await f.register({ id: 'CHAR-050-EP30-S01', seed: purpose, derivation, imageOwner, sourceReference });
    const adopted = await f.register({ id: 'CHAR-050-EP30-S01', seed: `${purpose}-new`, bytes: revisedPng, derivation, imageOwner, sourceReference });
    await f.galleryService.setCurrent({ projectId: 'p', imageId: adopted, operationId: String(index + 3).repeat(32) });
  }
  for (const [index, sourceName] of ['未命名参考.png', '绑定前.png'].entries()) {
    const importId = String(index + 1).repeat(32), path = `.ka/state/gallery/import-staging/${index}.png`;
    await put(f.sourceRoot, path, png);
    await f.galleryService.importExternalImage({ projectId: 'p', importId, sourceName, normalizedSourcePath: path });
    if (index) await f.galleryService.bindExternalAsset({ projectId: 'p', externalAssetId: `external-${importId}`,
      target: { assetId: 'PROP-002-EP1', assetKey: 'props:PROP-002-EP1', assetType: 'props', assetName: '铜钥匙' } });
  }
  const deleted = await f.register({ id: 'PROP-003-EP1', type: 'props', name: '已删除道具' });
  await f.galleryService.deleteImages({ projectId: 'p', imageId: deleted, scope: 'single' });
  const filtered = await f.galleryService.list({ projectId: 'p', types: ['characters'], query: '不存在', limit: 1, offset: 0 });
  assert.equal(filtered.assets.length, 0);
  const result = await exportGalleryDelivery(f.args);
  assert.equal(result.fileCount, 9);
  assert.deepEqual((await readdir(result.directory)).sort(), ['角色', '群演', '场景', '道具', '生物', '未分类'].sort());
  assert.deepEqual(await readFile(join(result.directory, '角色/CHAR-050-EP30-S01_小明（校服）.png')), png);
  for (const purpose of ['三视图', '衣领细节']) assert.deepEqual(await readFile(join(result.directory, `角色/CHAR-050-EP30-S01_小明（校服）-${purpose}.png`)), revisedPng);
  assert.deepEqual(await readdir(join(result.directory, '未分类')), ['未命名参考.png']);
  assert.ok(result.files.includes(join('道具', 'PROP-002-EP1_铜钥匙.png')));
  assert.ok(result.files.every((path) => path.split(/[\\/]/u).length === 2));
  await assert.rejects(exportGalleryDelivery(f.args), { code: 'GALLERY_EXPORT_DIRECTORY_EXISTS' });
  assert.deepEqual(await readFile(join(result.directory, '角色/CHAR-050-EP30-S01_小明（校服）.png')), png);
});

test('only explicitly taken cross-season images export; unrelated series gallery stays excluded', async (t) => {
  const f = await seriesFixture(t);
  await f.addImage('s1', f.style, 'origin');
  await f.service.sync('s1');
  await assert.rejects(planGalleryDelivery({ projectId: 's2', projectName: '第二季', galleryService: f.gallery }), { code: 'GALLERY_EXPORT_EMPTY' });
  const shared = (await f.service.list('s2')).styles[0];
  await f.service.take('s2', { action: 'take', galleryStyleId: shared.galleryStyleId });
  const destinationRoot = join(f.root, 'delivery'); await mkdir(destinationRoot);
  const result = await exportGalleryDelivery({ projectId: 's2', projectName: '第二季', galleryService: f.gallery, destinationRoot });
  assert.equal(result.fileCount, 1);
  assert.deepEqual(await readFile(join(result.directory, result.files[0])), png);
});

test('invalid names, duplicate purposes and source changes fail without overwriting or leaving a partial delivery', async (t) => {
  const f = await setup(t);
  const imageId = await f.register({ id: 'CHAR-001-EP1' });
  for (const projectName of ['../逃逸', 'CON', '尾随.', '名称/第二季']) {
    await assert.rejects(exportGalleryDelivery({ ...f.args, projectName }), { code: 'GALLERY_EXPORT_NAME_INVALID' });
  }
  const catalog = await f.galleryService.listStyles({ projectId: 'p' });
  const duplicate = structuredClone(catalog.styles[0]);
  duplicate.images = [{ ...duplicate.images[0], imageId: `img-${hash('different')}` }];
  duplicate.currentImageId = duplicate.images[0].imageId;
  await assert.rejects(planGalleryDelivery({ ...f.args, galleryService: { ...f.galleryService,
    listStyles: async () => ({ styles: [...catalog.styles, duplicate] }),
    getRevisionSource: () => f.galleryService.getRevisionSource({ projectId: 'p', imageId }) } }), { code: 'GALLERY_EXPORT_FILE_CONFLICT' });
  await assert.rejects(exportGalleryDelivery({ ...f.args, galleryService: { ...f.galleryService,
    readImage: async () => ({ bytes: revisedPng }) } }), { code: 'GALLERY_EXPORT_SOURCE_CHANGED' });
  assert.deepEqual(await readdir(f.destinationRoot), []);
  assert.deepEqual((await f.galleryService.readImage({ projectId: 'p', imageId })).bytes, png);
});
