import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, copyFile, readdir, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { createExternalAssetRegistrationService } from '../src/server/external-asset-registration-service.mjs';
import { validateExternalAssetWorkbookMatrices } from '../engine/scripts/lib/workbook/external-asset-registration.mjs';
import { createGalleryService } from '../src/server/gallery-service.mjs';
import { readFormalStyleIdentity } from '../src/server/gallery/formal-style-identity.mjs';
import { screenplayPipelinePaths } from '../src/server/screenplay-pipeline/contracts.mjs';
import { writeCurrentFormalAssets, readCurrentFormalAssets } from '../src/server/screenplay-pipeline/current-formal-assets.mjs';
import { ensureCurrentProjectLayoutV4 } from '../src/server/project-storage/current-project-layout.mjs';
import { Readable } from 'node:stream';
import { createGalleryApiRouteHandler } from '../src/server/routes/api/gallery-api-routes.mjs';
import * as http from '../src/server/server-http.mjs';
import { GalleryAdapter } from '../src/ui/services/gallery-adapter.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { screenplayStoragePaths } from '../engine/scripts/lib/project-storage-layout.mjs';
import { fileURLToPath } from 'node:url';
import { createImageRevisionQueueItems, validateImageRevisionQueueItem } from '../engine/scripts/lib/image-revision/queue-contracts.mjs';
import { getImageDerivationPreset, makeImageDerivationPresetSnapshot } from '../engine/scripts/lib/image-revision/derivation-presets.mjs';
import { createProductionWorkbenchOperations } from '../src/server/production-workbench-operations.mjs';
import { readProductionWorkbench } from '../src/server/production-workbench-service.mjs';
import { transactionalCommitJson } from '../engine/scripts/lib/pipeline-runtime/transaction-protocol.mjs';
import { createCurrentFormalAssetsDocument } from '../engine/scripts/lib/formal-assets-contract.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const revisedPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');
const hash = (value) => createHash('sha256').update(value).digest('hex');
const put = async (root, relative, bytes) => {
  await mkdir(dirname(join(root, relative)), { recursive: true });
  await writeFile(join(root, relative), bytes);
};
const buildQueue = async (f, args = []) => {
  const configs = join(f.root, 'assets/图片生成');
  await mkdir(configs, { recursive: true });
  for (const name of ['出图路由.json', '内置imagegen字段.json']) {
    await copyFile(new URL(`../engine/assets/图片生成/${name}`, import.meta.url), join(configs, name));
  }
  await promisify(execFile)(process.execPath, [fileURLToPath(new URL('../engine/scripts/pipeline/build_image_queue.mjs', import.meta.url)), f.root, '--api-prompts-env', ...args], {
    windowsHide: true, env: { ...process.env, KA_API_PROMPT_TEMPLATES_B64: Buffer.from(JSON.stringify({
      角色: '角色模板', 生物: '生物模板', 群演: '群演模板', 场景: '场景模板', 道具: '道具模板'
    })).toString('base64') }
  });
  return JSON.parse(await readFile(screenplayStoragePaths(join(f.root, 'cache/screenplay')).imageQueue, 'utf8'));
};

const fixture = async (t, internal = true) => {
  const root = await mkdtemp(join(tmpdir(), 'gallery-entity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await ensureCurrentProjectLayoutV4(root);
  const assets = ['校服', '礼服', '校服'].map((form, index) => ({
    assetId: `CHAR-00${index + 1}-EP1`, category: 'characters', assetName: `${index < 2 ? '小明' : '小红'}（${form}）`,
    productionNotes: `已采用制作说明 ${index + 1}`, scriptSetting: '剧本原文', appearanceCount: 1, sourceOrder: index + 1
  }));
  if (internal) await writeCurrentFormalAssets(root, { expectedSha256: null, operationId: 'publish', assets });
  const usage = { version: 1, sourceFingerprint: 'a'.repeat(64), assets: assets.map((asset, index) => ({
    ...asset, internalAssetId: `form-${index}`, internalEntityId: index < 2 ? 'person-a' : 'person-b',
    entityName: index < 2 ? '小明' : '小红', isDefault: index !== 1, decision: 'new', reason: '剧本明确日常穿校服'
  })) };
  const usagePath = join(root, 'cache/screenplay/asset-identity-usage.json');
  await mkdir(join(root, 'cache/screenplay'), { recursive: true });
  if (internal) await writeFile(usagePath, JSON.stringify(usage));
  const options = { resolveProjectRoot: async () => root };
  return { root, assets, usage, usagePath, options, gallery: createGalleryService(options) };
};

test('ordinary internal project exposes confirmed entities and independent styles before images without an Excel round trip', async (t) => {
  const f = await fixture(t);
  const { styles } = await f.gallery.listStyles({ projectId: 'p' });
  assert.equal(styles.length, 3);
  assert.deepEqual(styles.map((style) => style.name), ['校服', '礼服', '校服']);
  assert.equal(styles[0].entityId, styles[1].entityId);
  assert.notEqual(styles[0].entityId, styles[2].entityId, 'different subjects remain independent');
  assert.equal(styles[0].entity.name, '小明');
  assert.equal(styles[1].entity.defaultStyleId, styles[0].galleryStyleId);
  assert.equal(styles[1].entity.defaultReason, '剧本明确日常穿校服');
  assert.deepEqual(styles.map((style) => style.currentImageId), [null, null, null]);
  assert.equal(styles[0].description, '已采用制作说明 1');
  assert.deepEqual((await createGalleryService(f.options).listStyles({ projectId: 'p' })).styles, styles);
});

for (const faultPoint of ['formal-assets', 'series-usage', 'legacy-usage']) {
  test(`internal gallery identity stays on one transaction generation after ${faultPoint}`, async (t) => {
    const f = await fixture(t);
    const context = { id: 'p', projectRoot: await realpath(f.root) };
    let reached;
    const atFault = new Promise((resolve) => { reached = resolve; });
    let release;
    const resume = new Promise((resolve) => { release = resolve; });
    let held = false;
    const snapshot = readFormalStyleIdentity(context, [], { afterRead: async (point) => {
      if (point !== faultPoint || held) return;
      held = true; reached(); await resume;
    } });
    await atFault;
    const nextAssets = f.assets.map((asset, index) => ({
      ...asset, assetName: `${index < 2 ? '小明' : '小红'}（新代次${index + 1}）`,
      productionNotes: `新代次制作说明 ${index + 1}`
    }));
    const nextUsage = { ...f.usage, assets: f.usage.assets.map((asset, index) => ({
      ...asset, assetName: nextAssets[index].assetName
    })) };
    const cacheRoot = await realpath(join(f.root, 'cache/screenplay'));
    const storage = screenplayStoragePaths(cacheRoot);
    const commit = transactionalCommitJson(cacheRoot, `gallery_identity_${faultPoint.replace('-', '_')}`,
      new Map([[storage.formalAssets, createCurrentFormalAssetsDocument(nextAssets)], [f.usagePath, nextUsage]]));
    await new Promise((resolve) => setImmediate(resolve));
    release();
    const old = await snapshot;
    await commit;
    assert.equal(old.styles[0].description, '已采用制作说明 1');
    const next = await readFormalStyleIdentity(context, []);
    assert.equal(next.styles[0].description, '新代次制作说明 1');
    assert.equal(next.styles[0].name, '新代次1');
  });
}

test('external publication does not recover an abandoned internal identity seal', async (t) => {
  const f = await fixture(t);
  const paths = screenplayPipelinePaths(f.root);
  await mkdir(dirname(paths.externalAssetRegistration), { recursive: true });
  await writeFile(paths.externalAssetRegistration, JSON.stringify({ version: 1 }));
  await mkdir(dirname(paths.identitySealCurrent), { recursive: true });
  await writeFile(paths.identitySealCurrent, '{abandoned internal pointer');
  assert.equal(await readFormalStyleIdentity({ id: 'p', projectRoot: await realpath(f.root) }, []), null);
  assert.equal((await readCurrentFormalAssets(f.root)).document.assets[0].assetId, f.assets[0].assetId);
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

test('new production queue separates subjects and styles, including the same form label on different subjects', async (t) => {
  const f = await fixture(t);
  const queue = await buildQueue(f);
  assert.equal(queue.items.length, 3);
  const paths = queue.items.map((item) => item.outputPath.split('/'));
  assert.match(paths[0].at(-3), /^小明--[a-f0-9]+$/u);
  assert.match(paths[0].at(-2), /^校服--[a-f0-9]+$/u);
  assert.match(paths[1].at(-2), /^礼服--[a-f0-9]+$/u);
  assert.equal(paths[0].at(-3), paths[1].at(-3));
  assert.notEqual(paths[0].at(-3), paths[2].at(-3));
  assert.match(paths[0].at(-1), /CHAR-001-EP1/u);
  const oldPath = `输出/资产图/角色/${paths[0].at(-1)}`;
  await put(f.root, oldPath, png);
  const redraw = await buildQueue(f, ['--reference-redraw']);
  assert.equal(redraw.items.length, 1, 'an existing flat delivery remains a usable redraw source');
  assert.ok(redraw.items[0].references.includes(oldPath));
  assert.match(redraw.items[0].outputPath, /小明--[a-f0-9]+\/校服--[a-f0-9]+\//u);
  assert.deepEqual(await readFile(join(f.root, oldPath)), png);
  const current = await readCurrentFormalAssets(f.root);
  await writeCurrentFormalAssets(f.root, { expectedSha256: current.sha256, operationId: 'rename-delivery',
    assets: f.assets.map((asset, index) => index === 0 ? { ...asset, assetName: '小明（夏季校服）' } : asset) });
  const renamed = await buildQueue(f);
  const renamedParts = renamed.items[0].outputPath.split('/');
  assert.equal(renamedParts.at(-3), '重建版本', 'a later production epoch preserves prior images in place');
  assert.match(renamedParts.at(-2), /^[a-f0-9]+$/u);
  assert.match(renamedParts.at(-4), /^夏季校服--[a-f0-9]+$/u);
  assert.equal(renamedParts.at(-4).split('--')[1], paths[0].at(-2).split('--')[1], 'renaming does not change stable style identity');
  assert.deepEqual(await readFile(join(f.root, oldPath)), png, 'rebuilding must retain the original image bytes');
});

test('image imported into a confirmed style uses its delivery folder and appears once under that style', async (t) => {
  const f = await fixture(t);
  const before = (await f.gallery.listStyles({ projectId: 'p' })).styles;
  const staged = '.ka/state/gallery/fixture.png';
  await writeFile(join(f.root, staged), png);
  const imported = await f.gallery.importExternalImage({ projectId: 'p', importId: 'a'.repeat(32),
    sourceName: '人工校服.png', normalizedSourcePath: staged, target: { assetId: f.assets[0].assetId,
      assetName: f.assets[0].assetName, assetType: 'characters', assetKey: `characters:${f.assets[0].assetId}` } });
  const files = await readdir(join(f.root, '输出/资产图'), { recursive: true });
  const delivery = files.find((file) => file.endsWith('.png'))?.replaceAll('\\', '/');
  assert.match(delivery, /小明--[a-f0-9]+\/校服--[a-f0-9]+\/CHAR-001-EP1/u);
  const after = (await f.gallery.listStyles({ projectId: 'p' })).styles;
  assert.equal(after.length, 3);
  assert.equal(after.find((style) => style.galleryStyleId === before[0].galleryStyleId).currentImageId, imported.imageId);
  assert.equal(after.find((style) => style.galleryStyleId === before[1].galleryStyleId).currentImageId, null);
  assert.deepEqual((await f.gallery.readImage({ projectId: 'p', imageId: imported.imageId })).bytes, png);
});

for (const source of ['internal', 'external']) test(`${source} project keeps revisions, adoption, deletion and stable delivery isolated per style`, async (t) => {
  const f = await fixture(t, source === 'internal');
  if (source === 'external') {
    const parsed = validateExternalAssetWorkbookMatrices({ sheets: ['角色', '生物', '群演', '场景', '道具'].map((name) => ({ name,
      rows: [['资产ID', '资产名称', '制作说明'], ...(name === '角色' ? f.assets.slice(0, 2).map((a) => [a.assetId, a.assetName, a.productionNotes]) : [])] })) });
    const registration = createExternalAssetRegistrationService({ resolveProjectRoot: async () => f.root,
      materializeProjectRuntime: async () => {}, parseWorkbook: async () => ({ version: 1, source: 'external-workbook',
        filename: '资产.xlsx', sha256: hash('workbook'), registeredAt: new Date().toISOString(), ...parsed }) });
    await registration.registerWorkbook({ projectId: 'p', filename: '资产.xlsx', stream: Readable.from(['workbook']) });
    await assert.rejects(buildQueue(f), /PRODUCTION_REVIEW_REQUIRED/u, 'imported content must be reviewed before preparing images');
    const project = { projectId: 'p', projectRoot: f.root, displayName: '外部图库验收' };
    const operations = createProductionWorkbenchOperations({ workspace: {
      workspaceRoot: dirname(f.root), getProject: async () => project,
    }, supervisor: {}, delivery: {} });
    const data = await readProductionWorkbench(project);
    const locked = await operations.lock({ projectId: 'p', operationId: 'review-external-gallery',
      expectedRevision: data.production.revision });
    assert.equal(locked.production.lock.state, 'published');
  }
  const queue = await buildQueue(f);
  const register = async (index, parentImageId = null) => {
    const asset = f.assets[index];
    const imageId = `img-${hash(`${source}-${index}-${parentImageId}`)}`;
    const sourcePath = parentImageId ? `输出/资产图/返修/角色/${asset.assetId}/${imageId}.png` : queue.items[index].outputPath;
    await put(f.root, sourcePath, parentImageId ? revisedPng : png);
    await f.gallery.registerReceipt({ projectId: 'p', receipt: { imageId, assetId: asset.assetId,
      assetKey: `characters:${asset.assetId}`, assetType: 'characters', assetName: asset.assetName,
      parentImageId, sourcePath, originKind: parentImageId ? 'revision' : 'generation', backend: 'builtin',
      status: parentImageId ? 'pending' : 'current', prompt: '精确提示词', promptSource: 'exact', inputFingerprint: hash(imageId) } });
    return imageId;
  };
  const primary = await register(0);
  await register(1);
  const sourceImage = await f.gallery.getRevisionSource({ projectId: 'p', imageId: primary });
  const derived = await createImageRevisionQueueItems({ skillRoot: f.root, requests: [{
    assetId: sourceImage.assetId, assetKey: sourceImage.assetKey, assetName: sourceImage.assetName,
    assetType: sourceImage.assetType, parentImageId: primary, sourcePath: sourceImage.sourcePath,
    sourceSha256: sourceImage.sha256, sourceSize: sourceImage.size, projectRootIdentity: sourceImage.rootIdentity,
    basePrompt: sourceImage.prompt, revisionInstruction: '制作角色三视图',
    presetSnapshot: makeImageDerivationPresetSnapshot(getImageDerivationPreset('character-turnaround'))
  }] });
  const derivative = derived.items[0];
  assert.equal(dirname(derivative.outputPath), dirname(queue.items[0].outputPath), 'new turnaround shares the confirmed style delivery folder');
  assert.match(derivative.outputPath, /CHAR-001-EP1_img-/u);
  assert.deepEqual(validateImageRevisionQueueItem(JSON.parse(JSON.stringify(derivative))), derivative);
  await put(f.root, derivative.outputPath, revisedPng);
  await f.gallery.registerReceipt({ projectId: 'p', receipt: { imageId: derivative.imageId, assetId: derivative.assetId,
    assetKey: derivative.assetKey, assetType: derivative.assetType, assetName: derivative.assetName,
    parentImageId: primary, sourcePath: derivative.outputPath, originKind: 'derivation', backend: 'builtin',
    prompt: derivative.effectivePrompt, promptSource: 'exact', inputFingerprint: derivative.inputFingerprint,
    derivation: { presetId: derivative.presetSnapshot.id, presetVersion: derivative.presetSnapshot.version,
      presetTitle: derivative.presetSnapshot.title, outputPurpose: derivative.outputPurpose } } });
  assert.deepEqual((await f.gallery.readImage({ projectId: 'p', imageId: derivative.imageId })).bytes, revisedPng);
  const styles = (await f.gallery.listStyles({ projectId: 'p' })).styles;
  const target = styles.find((s) => s.assetId === f.assets[0].assetId);
  const other = styles.find((s) => s.assetId === f.assets[1].assetId);
  assert.equal(target.entityId, other.entityId);
  const revision = await register(0, primary);
  const receiptPath = join(f.root, `.ka/state/gallery/receipts/${revision}.json`);
  const receiptBefore = await readFile(receiptPath);
  assert.deepEqual(await f.gallery.getStyle({ projectId: 'p', galleryStyleId: other.galleryStyleId }), other);
  await f.gallery.setCurrent({ projectId: 'p', imageId: revision, operationId: 'b'.repeat(32) });
  assert.deepEqual(await readFile(join(f.root, queue.items[0].outputPath)), revisedPng);
  assert.deepEqual(await readFile(join(f.root, queue.items[1].outputPath)), png);
  assert.deepEqual((await f.gallery.readImage({ projectId: 'p', imageId: revision })).bytes, revisedPng);
  assert.equal((await f.gallery.getStyle({ projectId: 'p', galleryStyleId: target.galleryStyleId })).currentImageId, revision);
  assert.deepEqual(await f.gallery.getStyle({ projectId: 'p', galleryStyleId: other.galleryStyleId }), other);
  assert.deepEqual(await readFile(receiptPath), receiptBefore);
  const deleted = await f.gallery.deleteImages({ projectId: 'p', imageId: revision, scope: 'asset' });
  assert.equal((await f.gallery.getStyle({ projectId: 'p', galleryStyleId: target.galleryStyleId })).images.length, 0);
  assert.deepEqual(await f.gallery.getStyle({ projectId: 'p', galleryStyleId: other.galleryStyleId }), other);
  assert.deepEqual(await readFile(join(f.root, queue.items[1].outputPath)), png);
  await f.gallery.restoreTrash({ projectId: 'p', deletionId: deleted.deletionId });
  const restored = await createGalleryService(f.options).getStyle({ projectId: 'p', galleryStyleId: target.galleryStyleId });
  assert.equal(restored.currentImageId, revision);
  assert.deepEqual(new Set(restored.images.map((image) => image.imageId)), new Set([primary, revision, derivative.imageId]));
});
