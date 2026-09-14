import assert from 'node:assert/strict';
import { INDEX_VERSION } from '../src/server/gallery/index-cache.mjs';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  lstat,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';

import {
  createGalleryService,
  GalleryServiceError
} from '../src/server/gallery-service.mjs';
import {
  buildAndStoreIndex,
  galleryPaths,
  loadReceipts
} from '../src/server/gallery/gallery-index.mjs';
import { scanHistoricalImages } from '../src/server/gallery/historical-import.mjs';
import { readVerifiedPng } from '../src/server/gallery/path-safety.mjs';
import { makeImportedImageId } from '../src/server/gallery/receipt-contracts.mjs';
import {
  buildGalleryList,
  buildGalleryVersionPage
} from '../src/server/gallery/list-contracts.mjs';
import { MAX_GALLERY_IMAGE_BATCH_ITEMS } from '../src/shared/gallery-batch-contract.mjs';
import { generatePreviewWithPillow } from '../src/server/gallery/preview-store.mjs';

const PNG_A = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const PNG_B = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64'
);
const PNG_C = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAATdEVYdENvbW1lbnRcMGNvbXBldGl0b3Ie8iHbAAAAAElFTkSuQmCC',
  'base64'
);

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const imageId = (label) => `img-${createHash('sha256').update(label).digest('hex')}`;
const operationId = (label) => createHash('sha256').update(label).digest('hex').slice(0, 32);

const writeJson = async (target, value) => {
  await mkdir(join(target, '..'), { recursive: true });
  await writeFile(target, JSON.stringify(value), 'utf8');
};

const writePng = async (root, parts, bytes) => {
  const target = join(root, ...parts);
  await mkdir(join(target, '..'), { recursive: true });
  await writeFile(target, bytes);
  return target;
};

const writeGenerationReceipt = async ({
  root,
  id,
  outputPath,
  bytes,
  assetId = 'CHAR-001-EP1',
  assetName = '赵婉',
  assetType = 'characters',
  backend = 'builtin',
  prompt = '事件精确 Prompt',
  createdAt = '2026-08-08T00:00:00.000Z'
}) => {
  const digest = sha256(bytes);
  const receipt = {
    version: 2,
    kind: 'gallery-image-receipt',
    imageId: id,
    asset: {
      key: `${assetType}:${assetId}`,
      id: assetId,
      name: assetName,
      type: assetType
    },
    parentImageId: null,
    origin: { backend, kind: 'generation' },
    status: 'current',
    reviewStatus: 'current',
    outputPath,
    blobPath: `.ka/state/gallery/blobs/${digest.slice(0, 2)}/${digest}.png`,
    usedPrompt: prompt,
    promptSource: 'exact',
    revisionInstruction: '',
    inputFingerprint: 'event-input-fingerprint',
    sourceFile: null,
    file: { sha256: digest, size: bytes.length, width: 1, height: 1 },
    createdAt
  };
  await writeJson(join(root, '.ka', 'state', 'gallery', 'receipts', `${id}.json`), receipt);
  return receipt;
};

const makeProject = async ({ dependencies } = {}) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-gallery-service-'));
  const characterPath = '输出/资产图/角色/CHAR-001-EP1_赵婉.png';
  const scenePath = '输出/资产图/场景/SCENE-002-EP2_雨夜巷口.png';
  const propPath = '输出/资产图/道具/PROP-003-EP2_铜钥匙.png';
  await Promise.all([
    writePng(root, characterPath.split('/'), PNG_A),
    writePng(root, scenePath.split('/'), PNG_B),
    writePng(root, propPath.split('/'), PNG_C)
  ]);
  const longPrompt = `  角色精确生成上下文：${'细节'.repeat(120)}\n保留尾部空格  `;
  await Promise.all([
    writeJson(join(root, 'cache', '出图队列.json'), {
      version: 4,
      items: [
        {
          key: '角色:CHAR-001-EP1', sheetName: '角色', assetId: 'CHAR-001-EP1',
          assetName: '赵婉', prompt: longPrompt, outputPath: characterPath,
          inputFingerprint: 'character-input'
        },
        {
          key: '场景:SCENE-002-EP2', sheetName: '场景', assetId: 'SCENE-002-EP2',
          assetName: '雨夜巷口', prompt: '雨夜场景提示词', outputPath: scenePath,
          inputFingerprint: 'scene-input'
        }
      ]
    }),
    writeJson(join(root, 'cache', '出图进度.json'), {
      version: 3,
      items: {
        '角色:CHAR-001-EP1': {
          status: 'completed', backend: 'builtin', outputPath: characterPath,
          inputFingerprint: 'character-input', updatedAt: '2026-08-01T01:00:00.000Z'
        },
        '场景:SCENE-002-EP2': {
          status: 'completed', backend: 'api', outputPath: scenePath,
          inputFingerprint: 'scene-input', updatedAt: '2026-08-01T02:00:00.000Z'
        }
      }
    })
  ]);
  const service = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: root }),
    clock: () => new Date('2026-08-09T00:00:00.000Z'),
    dependencies
  });
  return { root, service, longPrompt, characterPath, scenePath, propPath };
};

const expectCode = async (promise, code) => assert.rejects(promise, (error) => {
  assert.ok(error instanceof GalleryServiceError, error?.stack ?? String(error));
  assert.equal(error.code, code);
  return true;
});

const registerPrimaryRevision = async (fixture, {
  label,
  original,
  bytes = PNG_B,
  createdAt = '2026-08-09T04:59:00.000Z'
}) => {
  const revisedId = imageId(label);
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, revisionPath.split('/'), bytes);
  const registration = await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1,
      imageId: revisedId,
      assetId: 'CHAR-001-EP1',
      assetName: '赵婉',
      assetType: 'characters',
      parentImageId: original,
      backend: 'builtin',
      status: 'pending_review',
      outputPath: revisionPath,
      usedPrompt: label,
      promptSource: 'exact',
      revisionInstruction: label,
      file: { sha256: sha256(bytes), size: bytes.length, width: 1, height: 1 },
      createdAt
    }
  });
  return { revisedId, revisionPath, registration };
};

test('pre-envelope state/gallery receipt paths remain readable after the directory moves into .ka', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const id = imageId('pre-envelope-receipt');
  const receipt = await writeGenerationReceipt({
    root: fixture.root,
    id,
    outputPath: fixture.characterPath,
    bytes: PNG_A
  });
  receipt.blobPath = receipt.blobPath.slice('.ka/'.length);
  await writeJson(join(fixture.root, '.ka', 'state', 'gallery', 'receipts', `${id}.json`), receipt);

  const loaded = await loadReceipts(fixture.root, galleryPaths(fixture.root));

  assert.equal(loaded.get(id)?.blobPath, `.ka/${receipt.blobPath}`);
  assert.equal(loaded.get(id)?.integrityStatus, 'available');
});

test('historical PNG files are imported with backend metadata and list DTO never exposes full prompts', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));

  const gallery = await fixture.service.list({ projectId: 'project-a' });
  assert.equal(gallery.version, 1);
  assert.equal(gallery.projectId, 'project-a');
  assert.equal(gallery.assets.length, 3);
  const character = gallery.assets.find((asset) => asset.assetId === 'CHAR-001-EP1');
  const scene = gallery.assets.find((asset) => asset.assetId === 'SCENE-002-EP2');
  const prop = gallery.assets.find((asset) => asset.assetId === 'PROP-003-EP2');
  assert.equal(character.assetName, '赵婉');
  assert.equal(character.assetType, 'characters');
  assert.equal(character.versions[0].backend, 'builtin');
  assert.equal(character.versions[0].promptSource, 'reconstructed');
  assert.equal(character.versions[0].promptAvailable, true);
  assert.equal([...character.versions[0].promptPreview].length, 160);
  assert.equal(Object.hasOwn(character.versions[0], 'prompt'), false);
  assert.equal(scene.versions[0].backend, 'api');
  assert.equal(prop.versions[0].backend, 'imported');
  assert.equal(prop.versions[0].promptSource, 'unavailable');
  assert.equal(prop.versions[0].promptAvailable, false);
  assert.equal(Object.hasOwn(prop.versions[0], 'promptPreview'), false);
  assert.deepEqual(prop.derivationMembers, []);

  const detail = await fixture.service.getImage({
    projectId: 'project-a', imageId: character.currentImageId
  });
  assert.deepEqual(detail, {
    version: 1,
    projectId: 'project-a',
    imageId: character.currentImageId,
    prompt: fixture.longPrompt,
    promptSource: 'reconstructed',
    promptAvailable: true,
    revisionInstruction: null
  });
  const content = await fixture.service.readImage({
    projectId: 'project-a', imageId: character.currentImageId
  });
  assert.deepEqual(content.bytes, PNG_A);
  assert.equal(content.etag, `"${sha256(PNG_A)}"`);
  assert.equal(Number.isFinite(Date.parse(content.lastModified)), true);

  const storedIndexText = await readFile(join(fixture.root, '.ka', 'state', 'gallery', 'index.json'), 'utf8');
  const storedIndex = JSON.parse(storedIndexText);
  assert.equal(storedIndex.version, INDEX_VERSION);
  assert.equal(storedIndex.receipts.length, 3);
  assert.equal(storedIndexText.includes(fixture.longPrompt), false);
  assert.equal(storedIndex.receipts.some((receipt) => Object.hasOwn(receipt, 'prompt')), false);
});

test('external imports bind as history, move as one effective asset, and round-trip through trash', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  await fixture.service.list({ projectId: 'project-a' });
  const importId = '0123456789abcdef0123456789abcdef';
  const stagedPath = '.ka/state/gallery/import-staging/external.png';
  await writePng(fixture.root, stagedPath.split('/'), PNG_B);

  const imported = await fixture.service.importExternalImage({
    projectId: 'project-a',
    importId,
    sourceName: '导演参考.jpg',
    normalizedSourcePath: stagedPath
  });
  assert.equal(imported.assetType, 'external');
  assert.equal(imported.idempotent, false);
  let state = await fixture.service.list({ projectId: 'project-a' });
  assert.equal(state.assets.some((asset) => asset.assetId === `external-${importId}`), true);

  await fixture.service.bindExternalAsset({
    projectId: 'project-a',
    externalAssetId: `external-${importId}`,
    target: {
      assetKey: 'characters:CHAR-001-EP1',
      assetType: 'characters',
      assetId: 'CHAR-001-EP1',
      assetName: '赵婉'
    }
  });
  state = await fixture.service.list({ projectId: 'project-a' });
  assert.equal(state.assets.some((asset) => asset.assetId === `external-${importId}`), false);
  const character = state.assets.find((asset) => asset.assetId === 'CHAR-001-EP1');
  assert.ok(character);
  assert.equal(character.currentImageId === imported.imageId, false);
  assert.equal(character.versions.some((version) => (
    version.imageId === imported.imageId
      && version.originKind === 'external_import'
      && version.sourceName === '导演参考.jpg'
      && version.binding?.status === 'bound'
  )), true);

  const deleted = await fixture.service.deleteImages({
    projectId: 'project-a',
    imageId: imported.imageId,
    scope: 'branch'
  });
  assert.equal(deleted.deletedCount, 1);
  assert.equal((await fixture.service.listTrash({ projectId: 'project-a' })).entries.length, 1);
  state = await fixture.service.list({ projectId: 'project-a' });
  assert.equal(state.assets.find((asset) => asset.assetId === 'CHAR-001-EP1')
    ?.versions.some((version) => version.imageId === imported.imageId), false);

  await fixture.service.restoreTrash({
    projectId: 'project-a',
    deletionId: deleted.deletionId
  });
  state = await fixture.service.list({ projectId: 'project-a' });
  assert.equal(state.assets.find((asset) => asset.assetId === 'CHAR-001-EP1')
    ?.versions.some((version) => version.imageId === imported.imageId), true);

  await fixture.service.unbindExternalAsset({
    projectId: 'project-a',
    externalAssetId: `external-${importId}`
  });
  state = await fixture.service.list({ projectId: 'project-a' });
  assert.equal(state.assets.some((asset) => asset.assetId === `external-${importId}`), true);
});

test('gallery deletion accepts a registered external queue that is still waiting for batch configuration', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  await fixture.service.list({ projectId: 'project-a' });
  const importId = 'abcdef0123456789abcdef0123456789';
  const stagedPath = '.ka/state/gallery/import-staging/pending-registration.png';
  await writePng(fixture.root, stagedPath.split('/'), PNG_B);
  const imported = await fixture.service.importExternalImage({
    projectId: 'project-a',
    importId,
    sourceName: '待配置队列验收.png',
    normalizedSourcePath: stagedPath
  });
  await writeJson(join(fixture.root, 'cache', '出图队列.json'), {
    version: 4,
    registrationPendingBuild: true,
    assetRegistration: {
      version: 1,
      source: 'external-workbook',
      filename: '资产表.xlsx',
      sha256: 'a'.repeat(64),
      registeredAt: '2026-08-08T00:00:00.000Z',
      assetCount: 1
    },
    items: []
  });
  await unlink(join(fixture.root, 'cache', '出图进度.json'));

  const deleted = await fixture.service.deleteImages({
    projectId: 'project-a',
    imageId: imported.imageId,
    scope: 'branch'
  });

  assert.equal(deleted.deletedCount, 1);
  assert.equal((await fixture.service.listTrash({ projectId: 'project-a' })).entries.length, 1);
});

test('historical import recognizes seasonal external asset IDs instead of degrading to legacy IDs', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  await writePng(
    fixture.root,
    ['输出', '资产图', '角色', 'CHR-107-S07_刘宏（天子冕服）.png'],
    PNG_B
  );

  const gallery = await fixture.service.list({ projectId: 'project-a', refresh: true });
  const seasonal = gallery.assets.find((asset) => asset.assetId === 'CHR-107-S07');
  assert.ok(seasonal);
  assert.equal(seasonal.assetName, '刘宏（天子冕服）');
  assert.equal(seasonal.assetType, 'characters');
  const receipts = await loadReceipts(fixture.root, galleryPaths(fixture.root));
  assert.equal(receipts.get(seasonal.currentImageId)?.assetKey, 'characters:CHR-107-S07');
  assert.equal(gallery.assets.some((asset) => asset.assetId.startsWith('legacy-')), false);
});

test('a newly committed rebuild receipt becomes current while the previous image stays in history', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', refresh: true });
  const previous = before.assets.find((asset) => asset.assetId === 'CHAR-001-EP1');
  const rebuiltId = imageId('rebuild-generation-event');
  await writeGenerationReceipt({
    root: fixture.root,
    id: rebuiltId,
    outputPath: '输出/资产图/角色/重建版本/epoch/CHAR-001-EP1_赵婉.png',
    bytes: PNG_B,
    createdAt: new Date(Date.now() + 60_000).toISOString()
  });
  await writePng(
    fixture.root,
    ['输出', '资产图', '角色', '重建版本', 'epoch', 'CHAR-001-EP1_赵婉.png'],
    PNG_B
  );
  const after = await fixture.service.list({ projectId: 'project-a', refresh: true });
  const current = after.assets.find((asset) => asset.assetId === 'CHAR-001-EP1');
  assert.equal(current.currentImageId, rebuiltId);
  assert.equal(current.versions.some((version) => version.imageId === previous.currentImageId), true);
  assert.equal(current.versionCount >= 2, true);
});

test('first ordinary registration creates one stable primary image group and current version', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const registeredImageId = imageId('first-primary-group-registration');
  const outputPath = '输出/资产图/角色/CHAR-NEW-001_新角色.png';
  await writePng(fixture.root, outputPath.split('/'), PNG_B);
  const request = {
    projectId: 'project-a',
    receipt: {
      version: 1,
      imageId: registeredImageId,
      assetKey: 'characters:CHAR-NEW-001',
      assetId: 'CHAR-NEW-001',
      assetName: '新角色',
      assetType: 'characters',
      parentImageId: null,
      backend: 'builtin',
      status: 'current',
      outputPath,
      usedPrompt: '首次普通生成',
      promptSource: 'exact',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T04:00:00.000Z'
    }
  };

  const first = await fixture.service.registerReceipt(request);
  const replay = await fixture.service.registerReceipt(request);
  const recoveredService = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root }),
    clock: () => new Date('2026-08-09T00:00:00.000Z')
  });
  const recoveredReplay = await recoveredService.registerReceipt(request);

  assert.equal(first.version, 2);
  assert.match(first.groupId, /^grp-[a-f0-9]{64}$/u);
  assert.equal(first.purpose, 'primary');
  assert.equal(first.currentVersionId, registeredImageId);
  assert.equal(first.imageId, registeredImageId);
  assert.deepEqual(replay, first);
  assert.deepEqual(recoveredReplay, first);
});

test('image group list keeps a non-current ordinary generation in primary history', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const currentImageId = before.assets[0].currentImageId;
  const historicalImageId = imageId('ordinary-primary-history');
  const outputPath = '输出/资产图/角色/历史版本/CHAR-001-EP1_赵婉.png';
  await writePng(fixture.root, outputPath.split('/'), PNG_B);
  const registration = await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1,
      imageId: historicalImageId,
      assetKey: 'characters:CHAR-001-EP1',
      assetId: 'CHAR-001-EP1',
      assetName: '赵婉',
      assetType: 'characters',
      parentImageId: null,
      backend: 'builtin',
      status: 'history',
      outputPath,
      usedPrompt: '普通生成但尚未设为当前主图',
      promptSource: 'exact',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T05:00:00.000Z'
    }
  });

  const result = await fixture.service.listImageGroups({
    projectId: 'project-a', assetId: 'CHAR-001-EP1'
  });

  assert.equal(result.version, 3);
  assert.equal(result.projectId, 'project-a');
  assert.equal(result.assetId, 'CHAR-001-EP1');
  assert.equal(result.groups.length, 1);
  const { currentVersion, ...groupSummary } = result.groups[0];
  assert.deepEqual(groupSummary, {
    groupId: registration.groupId,
    groupType: 'primary',
    purpose: 'primary',
    assetId: 'CHAR-001-EP1',
    assetName: '赵婉',
    assetType: 'characters',
    currentVersionId: currentImageId,
    versionCount: 2,
    historyVersionCount: 1
  });
  const { promptPreview: _promptPreview, ...expectedCurrent } = before.assets[0].versions
    .find((item) => item.imageId === currentImageId);
  assert.deepEqual(currentVersion, {
    ...expectedCurrent,
    groupId: registration.groupId,
    assetId: 'CHAR-001-EP1'
  });
  assert.equal(Object.hasOwn(currentVersion, 'promptPreview'), false);
  assert.equal(JSON.stringify(result).includes(fixture.longPrompt), false);
});

test('image group detail separates the explicit current version from primary history', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const currentImageId = before.assets[0].currentImageId;
  const historicalImageId = imageId('primary-group-detail-history');
  const outputPath = '输出/资产图/角色/历史版本/CHAR-001-EP1_详情历史.png';
  await writePng(fixture.root, outputPath.split('/'), PNG_B);
  const registration = await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1,
      imageId: historicalImageId,
      assetKey: 'characters:CHAR-001-EP1',
      assetId: 'CHAR-001-EP1',
      assetName: '赵婉',
      assetType: 'characters',
      parentImageId: null,
      backend: 'api',
      status: 'history',
      outputPath,
      usedPrompt: '另一次普通生成',
      promptSource: 'exact',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T05:30:00.000Z'
    }
  });

  const detail = await fixture.service.getImageGroup({
    projectId: 'project-a', groupId: registration.groupId
  });

  assert.equal(detail.groupId, registration.groupId);
  assert.equal(detail.groupType, 'primary');
  assert.equal(detail.purpose, 'primary');
  assert.equal(detail.currentVersionId, currentImageId);
  assert.equal(detail.currentVersion.imageId, currentImageId);
  assert.equal(detail.currentVersion.reviewStatus, 'current');
  assert.deepEqual(detail.historyVersions.map((version) => version.imageId), [historicalImageId]);
  assert.equal(detail.historyVersions[0].groupId, registration.groupId);
  assert.equal(detail.historyVersions[0].reviewStatus, 'history');
});

test('image group current-version read returns the pointer without loading group history', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const groups = await fixture.service.listImageGroups({
    projectId: 'project-a', assetId: 'CHAR-001-EP1'
  });
  const group = groups.groups[0];

  const current = await fixture.service.getImageGroupCurrentVersion({
    projectId: 'project-a', groupId: group.groupId
  });

  assert.deepEqual(current, {
    version: 3,
    projectId: 'project-a',
    groupId: group.groupId,
    purpose: 'primary',
    currentVersionId: group.currentVersionId,
    currentVersion: group.currentVersion
  });
  assert.equal(Object.hasOwn(current, 'historyVersions'), false);
});

test('asset summaries expose the latest member for each derivation preset even beyond inline history', async () => {
  const primaryId = imageId('group-primary');
  const primary = {
    imageId: primaryId,
    assetKey: 'characters:CHAR-GROUP',
    assetId: 'CHAR-GROUP',
    assetName: '编组角色',
    assetType: 'characters',
    parentImageId: null,
    outputPurpose: 'primary',
    derivation: null,
    backend: 'builtin',
    promptSource: 'unavailable',
    promptAvailable: false,
    storedStatus: 'current',
    source: { width: 1024, height: 1536 },
    integrityStatus: 'available',
    lineageStatus: 'root',
    createdAt: '2026-08-01T00:00:00.000Z'
  };
  const history = Array.from({ length: 10 }, (_, index) => ({
    ...primary,
    imageId: imageId(`group-history-${index}`),
    parentImageId: primaryId,
    storedStatus: 'history',
    lineageStatus: 'ok',
    createdAt: `2026-08-${String(index + 2).padStart(2, '0')}T00:00:00.000Z`
  }));
  const turnaround = [1, 2].map((day) => ({
    ...primary,
    imageId: imageId(`group-turnaround-${day}`),
    parentImageId: primaryId,
    outputPurpose: 'turnaround',
    derivation: {
      presetId: 'character-turnaround',
      presetVersion: 1,
      presetTitle: '角色三视图',
      outputPurpose: 'turnaround'
    },
    storedStatus: 'pending',
    lineageStatus: 'ok',
    createdAt: `2026-08-${20 + day}T00:00:00.000Z`
  }));
  const index = {
    receipts: [primary, ...history, ...turnaround],
    currentByAsset: { [primary.assetKey]: primaryId },
    approvedImageIds: []
  };
  const gallery = await buildGalleryList({
    projectId: 'project-a',
    index,
    loadReceipt: async (receipt) => receipt
  });
  const [asset] = gallery.assets;
  assert.equal(asset.derivationMembers.length, 1);
  assert.equal(asset.derivationMembers[0].imageId, turnaround[1].imageId);
  assert.equal(asset.derivationMembers[0].derivationPresetId, 'character-turnaround');
  assert.equal(asset.derivationMembers[0].derivationTitle, '角色三视图');
  assert.equal(asset.versions.some((version) => version.imageId === turnaround[1].imageId), true);
  assert.equal(asset.versions.length, 8);
});

test('ordinary generation events suppress only their exact historical alias and can rebuild after receipt loss', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const eventIds = [imageId('ordinary-event-a'), imageId('ordinary-event-b')];
  await Promise.all(eventIds.map((id, index) => writeGenerationReceipt({
    root: fixture.root,
    id,
    outputPath: fixture.characterPath,
    bytes: PNG_A,
    backend: index ? 'api' : 'builtin',
    prompt: `event prompt ${index}`,
    createdAt: `2026-08-08T00:00:0${index}.000Z`
  })));
  const historicalId = makeImportedImageId({
    assetKey: 'characters:CHAR-001-EP1',
    sha256: sha256(PNG_A)
  });
  const historicalReceiptPath = join(
    fixture.root, '.ka', 'state', 'gallery', 'receipts', `${historicalId}.json`
  );

  const first = await fixture.service.list({
    projectId: 'project-a', limit: 20, offset: 0, refresh: true
  });
  const character = first.assets.find((asset) => asset.assetId === 'CHAR-001-EP1');
  const prop = first.assets.find((asset) => asset.assetId === 'PROP-003-EP2');
  assert.equal(character.versionCount, 2);
  assert.deepEqual(
    new Set(character.versions.map((version) => version.imageId)),
    new Set(eventIds)
  );
  await assert.rejects(readFile(historicalReceiptPath), (error) => error?.code === 'ENOENT');
  assert.equal(prop.versionCount, 1, 'same SHA on another asset/path must still import');

  await Promise.all(eventIds.map((id) => rm(join(
    fixture.root, '.ka', 'state', 'gallery', 'receipts', `${id}.json`
  ))));
  const rebuilt = await fixture.service.list({
    projectId: 'project-a', limit: 20, offset: 0, refresh: true
  });
  const rebuiltCharacter = rebuilt.assets.find((asset) => asset.assetId === 'CHAR-001-EP1');
  assert.equal(rebuiltCharacter.versionCount, 1);
  assert.equal(rebuiltCharacter.currentImageId, historicalId);
  assert.equal(JSON.parse(await readFile(historicalReceiptPath, 'utf8')).imageId, historicalId);
});

test('same asset and SHA on another canonical path does not hide a real historical image', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const alternatePath = fixture.characterPath.replace('.png', '_alternate.png');
  await writePng(fixture.root, alternatePath.split('/'), PNG_A);
  const alternateEventId = imageId('alternate-path-event');
  await writeGenerationReceipt({
    root: fixture.root,
    id: alternateEventId,
    outputPath: alternatePath,
    bytes: PNG_A
  });
  const historicalId = makeImportedImageId({
    assetKey: 'characters:CHAR-001-EP1',
    sha256: sha256(PNG_A)
  });

  const gallery = await fixture.service.list({
    projectId: 'project-a', limit: 20, offset: 0, refresh: true
  });
  const character = gallery.assets.find((asset) => asset.assetId === 'CHAR-001-EP1');
  assert.equal(character.versionCount, 2);
  assert.deepEqual(
    new Set(character.versions.map((version) => version.imageId)),
    new Set([alternateEventId, historicalId])
  );
});

test('cached detail and content reads do not repeat full receipt or historical scans', async (t) => {
  let loadCount = 0;
  let scanCount = 0;
  let buildCount = 0;
  const fixture = await makeProject({
    dependencies: {
      loadReceipts: async (...args) => {
        loadCount += 1;
        return loadReceipts(...args);
      },
      scanHistoricalImages: async (...args) => {
        scanCount += 1;
        return scanHistoricalImages(...args);
      },
      buildAndStoreIndex: async (...args) => {
        buildCount += 1;
        return buildAndStoreIndex(...args);
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));

  const listed = await fixture.service.list({ projectId: 'project-a' });
  const currentImageId = listed.assets[0].currentImageId;
  assert.deepEqual({ loadCount, scanCount, buildCount }, {
    loadCount: 1, scanCount: 1, buildCount: 1
  });

  await fixture.service.getImage({ projectId: 'project-a', imageId: currentImageId });
  await fixture.service.getImage({ projectId: 'project-a', imageId: currentImageId });
  await fixture.service.readImage({ projectId: 'project-a', imageId: currentImageId });
  await fixture.service.readImage({ projectId: 'project-a', imageId: currentImageId });
  await fixture.service.getRevisionSources({
    projectId: 'project-a', imageIds: [currentImageId]
  });
  assert.deepEqual({ loadCount, scanCount, buildCount }, {
    loadCount: 1, scanCount: 1, buildCount: 1
  });

  const selectedAsset = listed.assets[0];
  const revisedId = imageId('cache-consistency-revision');
  const outputPath = `输出/资产图/返修/${selectedAsset.assetType}/${selectedAsset.assetId}/${revisedId}.png`;
  await writePng(fixture.root, outputPath.split('/'), PNG_B);
  const registered = await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1,
      imageId: revisedId,
      assetId: selectedAsset.assetId,
      assetName: selectedAsset.assetName,
      assetType: selectedAsset.assetType,
      parentImageId: currentImageId,
      backend: 'builtin',
      status: 'pending_review',
      outputPath,
      usedPrompt: 'cache consistency prompt',
      promptSource: 'exact',
      revisionInstruction: 'cache consistency revision',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T06:00:00.000Z'
    }
  });
  assert.equal(registered.imageId, revisedId);
  assert.deepEqual({ loadCount, scanCount, buildCount }, {
    loadCount: 1, scanCount: 1, buildCount: 2
  });
  assert.equal((await fixture.service.getImage({
    projectId: 'project-a', imageId: revisedId
  })).imageId, revisedId);
  assert.deepEqual({ loadCount, scanCount, buildCount }, {
    loadCount: 1, scanCount: 1, buildCount: 2
  });

  const selected = await fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId: operationId('cache-consistency')
  });
  assert.equal(selected.currentImageId, revisedId);
  assert.deepEqual({ loadCount, scanCount, buildCount }, {
    loadCount: 1, scanCount: 1, buildCount: 3
  });
  assert.deepEqual((await fixture.service.readImage({
    projectId: 'project-a', imageId: revisedId
  })).bytes, PNG_B);
  assert.deepEqual({ loadCount, scanCount, buildCount }, {
    loadCount: 1, scanCount: 1, buildCount: 3
  });

  await fixture.service.reconcile({ projectId: 'project-a' });
  assert.deepEqual({ loadCount, scanCount, buildCount }, {
    loadCount: 2, scanCount: 2, buildCount: 4
  });
});

test('a project root identity change invalidates the cached gallery index', async (t) => {
  const fixture = await makeProject();
  const replacementRoot = await mkdtemp(join(tmpdir(), 'ka-gallery-replacement-'));
  t.after(() => Promise.all([
    rm(fixture.root, { recursive: true, force: true }),
    rm(replacementRoot, { recursive: true, force: true })
  ]));
  const replacementPath = '输出/资产图/道具/PROP-999-EP1_替换项目.png';
  await writePng(replacementRoot, replacementPath.split('/'), PNG_B);
  let activeRoot = fixture.root;
  let scanCount = 0;
  const service = createGalleryService({
    resolveProjectRoot: async () => activeRoot,
    dependencies: {
      scanHistoricalImages: async (...args) => {
        scanCount += 1;
        return scanHistoricalImages(...args);
      }
    }
  });

  const original = await service.list({ projectId: 'project-a' });
  const originalImageId = original.assets[0].currentImageId;
  assert.equal(scanCount, 1);

  activeRoot = replacementRoot;
  await expectCode(
    service.getImage({ projectId: 'project-a', imageId: originalImageId }),
    'GALLERY_IMAGE_NOT_FOUND'
  );
  assert.equal(scanCount, 2);

  const replacementAssetKey = 'props:PROP-999-EP1';
  const replacementImageId = `img-${createHash('sha256')
    .update(replacementAssetKey).update('\0').update(sha256(PNG_B)).digest('hex')}`;
  const detail = await service.getImage({ projectId: 'project-a', imageId: replacementImageId });
  assert.equal(detail.imageId, replacementImageId);
  assert.equal(scanCount, 2);
});

test('recreating a project at the same canonical path invalidates the old root identity', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  let scanCount = 0;
  const service = createGalleryService({
    resolveProjectRoot: async () => fixture.root,
    dependencies: {
      scanHistoricalImages: async (...args) => {
        scanCount += 1;
        return scanHistoricalImages(...args);
      }
    }
  });

  const original = await service.list({ projectId: 'project-a' });
  const originalAsset = original.assets.find((asset) => asset.assetId === 'CHAR-001-EP1');
  const originalImageId = originalAsset.currentImageId;
  assert.equal((await service.getImage({
    projectId: 'project-a', imageId: originalImageId
  })).prompt, fixture.longPrompt);
  assert.equal(scanCount, 1);

  await rm(fixture.root, { recursive: true, force: true });
  await mkdir(fixture.root, { recursive: true });
  const replacementPrompt = '  replacement project prompt\nwith trailing spaces  ';
  const replacementKey = '角色:CHAR-999-EP1';
  await Promise.all([
    writePng(fixture.root, fixture.characterPath.split('/'), PNG_A),
    writeJson(join(fixture.root, 'cache', '出图队列.json'), {
      version: 4,
      items: [{
        key: replacementKey,
        sheetName: '角色',
        assetId: 'CHAR-999-EP1',
        assetName: '替换项目角色',
        prompt: replacementPrompt,
        outputPath: fixture.characterPath,
        inputFingerprint: 'replacement-input'
      }]
    }),
    writeJson(join(fixture.root, 'cache', '出图进度.json'), {
      version: 3,
      items: {
        [replacementKey]: {
          status: 'completed',
          backend: 'builtin',
          outputPath: fixture.characterPath,
          inputFingerprint: 'replacement-input',
          updatedAt: '2026-08-09T07:00:00.000Z'
        }
      }
    })
  ]);

  await expectCode(
    service.getImage({ projectId: 'project-a', imageId: originalImageId }),
    'GALLERY_IMAGE_NOT_FOUND'
  );
  assert.equal(scanCount, 2);

  const replacementAssetKey = 'characters:CHAR-999-EP1';
  const replacementImageId = `img-${createHash('sha256')
    .update(replacementAssetKey).update('\0').update(sha256(PNG_A)).digest('hex')}`;
  assert.notEqual(replacementImageId, originalImageId);
  const replacement = await service.getImage({
    projectId: 'project-a', imageId: replacementImageId
  });
  assert.equal(replacement.prompt, replacementPrompt);
  assert.notEqual(replacement.prompt, fixture.longPrompt);
  assert.equal(scanCount, 2);
});

test('cached reads fail closed when the project root changes after PNG verification', async (t) => {
  let armed = false;
  let replacementRoot = '';
  let movedRoot = '';
  const fixture = await makeProject({
    dependencies: {
      readVerifiedPng: async (...args) => {
        const verified = await readVerifiedPng(...args);
        if (armed) {
          armed = false;
          await rename(args[0], movedRoot);
          await rename(replacementRoot, args[0]);
        }
        return verified;
      }
    }
  });
  replacementRoot = await mkdtemp(join(tmpdir(), 'ka-gallery-checkpoint-replacement-'));
  movedRoot = `${fixture.root}-old-root`;
  t.after(() => Promise.all([
    rm(fixture.root, { recursive: true, force: true }),
    rm(movedRoot, { recursive: true, force: true }),
    rm(replacementRoot, { recursive: true, force: true })
  ]));

  const listed = await fixture.service.list({ projectId: 'project-a' });
  const original = listed.assets.find((asset) => asset.assetId === 'CHAR-001-EP1');
  await writePng(replacementRoot, fixture.characterPath.split('/'), PNG_A);
  armed = true;

  await expectCode(fixture.service.getImage({
    projectId: 'project-a',
    imageId: original.currentImageId
  }), 'PROJECT_ROOT_CHANGED');

  const replacement = await fixture.service.getImage({
    projectId: 'project-a',
    imageId: original.currentImageId
  });
  assert.equal(replacement.prompt, '');
  assert.equal(replacement.promptAvailable, false);
  assert.notEqual(replacement.prompt, fixture.longPrompt);
});

test('receipt mutation does not report success when the project root changes mid-operation', async (t) => {
  let armed = false;
  let replacementRoot = '';
  let movedRoot = '';
  const fixture = await makeProject({
    dependencies: {
      readVerifiedPng: async (...args) => {
        const verified = await readVerifiedPng(...args);
        if (armed) {
          armed = false;
          await rename(args[0], movedRoot);
          await rename(replacementRoot, args[0]);
        }
        return verified;
      }
    }
  });
  replacementRoot = await mkdtemp(join(tmpdir(), 'ka-gallery-mutation-replacement-'));
  movedRoot = `${fixture.root}-old-root`;
  t.after(() => Promise.all([
    rm(fixture.root, { recursive: true, force: true }),
    rm(movedRoot, { recursive: true, force: true }),
    rm(replacementRoot, { recursive: true, force: true })
  ]));

  const revisedId = imageId('root-change-during-receipt-mutation');
  const outputPath = `输出/资产图/返修/characters/CHAR-777-EP1/${revisedId}.png`;
  await Promise.all([
    writePng(fixture.root, outputPath.split('/'), PNG_B),
    writePng(replacementRoot, outputPath.split('/'), PNG_B)
  ]);
  armed = true;

  await expectCode(fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1,
      imageId: revisedId,
      assetId: 'CHAR-777-EP1',
      assetName: '换根测试角色',
      assetType: 'characters',
      parentImageId: null,
      backend: 'builtin',
      status: 'current',
      outputPath,
      usedPrompt: '不得在目录身份变化后报告成功',
      promptSource: 'exact',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T08:00:00.000Z'
    }
  }), 'PROJECT_ROOT_CHANGED');
  await assert.rejects(
    readFile(join(
      fixture.root,
      'cache',
      '图库',
      'receipts',
      `${revisedId}.json`
    )),
    (error) => error?.code === 'ENOENT'
  );
});

test('current selection leaves a replacement root untouched when index refresh changes roots', async (t) => {
  let armed = false;
  let replacementRoot = '';
  let movedRoot = '';
  const fixture = await makeProject({
    dependencies: {
      buildAndStoreIndex: async (...args) => {
        if (armed) {
          armed = false;
          await rename(args[0], movedRoot);
          await rename(replacementRoot, args[0]);
        }
        return buildAndStoreIndex(...args);
      }
    }
  });
  replacementRoot = await mkdtemp(join(tmpdir(), 'ka-gallery-current-replacement-'));
  movedRoot = `${fixture.root}-old-root`;
  t.after(() => Promise.all([
    rm(fixture.root, { recursive: true, force: true }),
    rm(movedRoot, { recursive: true, force: true }),
    rm(replacementRoot, { recursive: true, force: true })
  ]));

  const listed = await fixture.service.list({ projectId: 'project-a' });
  const selected = listed.assets.find((asset) => asset.assetId === 'CHAR-001-EP1');
  const revisedId = imageId('replacement-root-current-history');
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, revisionPath.split('/'), PNG_B);
  await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1, imageId: revisedId, assetId: selected.assetId,
      assetName: selected.assetName, assetType: selected.assetType,
      parentImageId: selected.currentImageId, backend: 'builtin',
      status: 'pending_review', outputPath: revisionPath,
      usedPrompt: '根目录切换期间设置当前主图', promptSource: 'exact',
      revisionInstruction: '根目录身份变化必须失败关闭',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T07:30:00.000Z'
    }
  });
  armed = true;
  await expectCode(fixture.service.setCurrent({
    projectId: 'project-a',
    imageId: revisedId,
    operationId: operationId('replacement-root')
  }), 'PROJECT_ROOT_CHANGED');
  await assert.rejects(
    readFile(join(fixture.root, '.ka', 'state', 'gallery', 'current.json')),
    (error) => error?.code === 'ENOENT'
  );
});

test('asset type and id/name query filters return only matching asset cards', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));

  const scenes = await fixture.service.list({ projectId: 'project-a', types: ['scenes'] });
  assert.deepEqual(scenes.assets.map((asset) => asset.assetId), ['SCENE-002-EP2']);
  const byId = await fixture.service.list({ projectId: 'project-a', query: 'char-001' });
  assert.deepEqual(byId.assets.map((asset) => asset.assetName), ['赵婉']);
  const byName = await fixture.service.list({ projectId: 'project-a', query: '钥匙' });
  assert.deepEqual(byName.assets.map((asset) => asset.assetId), ['PROP-003-EP2']);
  assert.equal((await fixture.service.list({ projectId: 'project-a', types: [] })).assets.length, 0);
  await expectCode(
    fixture.service.list({ projectId: 'project-a', types: ['../characters'] }),
    'INVALID_GALLERY_FILTER'
  );
});

test('revision receipts create pending history and explicit selection syncs group current and output', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('revised-character');
  const outputPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  const exactPrompt = '  保持人物不变，将表情改为微笑\n保留结尾空格  ';
  await writePng(fixture.root, outputPath.split('/'), PNG_B);
  const registration = await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1,
      imageId: revisedId,
      assetKey: 'characters:CHAR-001-EP1',
      assetId: 'CHAR-001-EP1',
      assetName: '赵婉',
      assetType: 'characters',
      parentImageId: original,
      backend: 'builtin',
      status: 'pending_review',
      outputPath,
      usedPrompt: exactPrompt,
      promptSource: 'exact',
      revisionInstruction: '改成微笑',
      inputFingerprint: 'revision-input',
      sourceFile: { path: fixture.characterPath, sha256: sha256(PNG_A), size: PNG_A.length },
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T03:00:00.000Z'
    }
  });
  assert.equal(registration.currentImageId, original);
  assert.equal(registration.reviewStatus, 'pending');

  const pending = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  assert.equal(pending.assets.length, 1);
  assert.equal(pending.assets[0].versions.length, 2);
  assert.equal(pending.assets[0].pendingReviewCount, 1);
  assert.equal(pending.assets[0].currentImageId, original);
  assert.equal(pending.assets[0].versions.find((item) => item.imageId === revisedId).reviewStatus, 'pending');
  const pendingGroup = await fixture.service.getImageGroup({
    projectId: 'project-a', groupId: registration.groupId
  });
  assert.equal(pendingGroup.currentVersion.imageId, original);
  assert.deepEqual(pendingGroup.historyVersions.map((item) => item.imageId), [revisedId]);
  assert.equal(pendingGroup.historyVersions[0].reviewStatus, 'pending');

  const selected = await fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId: operationId('revision-selection')
  });
  assert.deepEqual(selected, {
    version: 1,
    projectId: 'project-a',
    assetId: 'CHAR-001-EP1',
    imageId: revisedId,
    currentImageId: revisedId
  });
  const selectedIndex = JSON.parse(await readFile(galleryPaths(fixture.root).index, 'utf8'));
  assert.equal(
    typeof selectedIndex.outputIdentityByGroup[registration.groupId]?.inoExact,
    'string'
  );
  assert.equal(selectedIndex.unownedOutputByGroup[registration.groupId], undefined);
  const after = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  assert.equal(after.assets[0].currentImageId, revisedId);
  assert.equal(after.assets[0].pendingReviewCount, 0);
  assert.equal(after.assets[0].versions.find((item) => item.imageId === revisedId).reviewStatus, 'current');
  assert.equal(after.assets[0].versions.find((item) => item.imageId === original).reviewStatus, 'history');
  assert.deepEqual(await readFile(join(fixture.root, ...fixture.characterPath.split('/'))), PNG_B);

  const source = await fixture.service.getRevisionSource({ projectId: 'project-a', imageId: revisedId });
  assert.equal(source.projectRoot, await realpath(fixture.root));
  assert.equal(
    source.sourcePath,
    `.ka/state/gallery/blobs/${sha256(PNG_B).slice(0, 2)}/${sha256(PNG_B)}.png`
  );
  assert.deepEqual((await fixture.service.readImage({
    projectId: 'project-a', imageId: revisedId
  })).bytes, PNG_B);
  assert.equal(source.assetType, 'characters');
  assert.equal(source.parentImageId, original);
  assert.equal(source.prompt, exactPrompt);
  assert.equal((await fixture.service.getImage({
    projectId: 'project-a', imageId: revisedId
  })).prompt, exactPrompt);
  assert.equal(source.sha256, sha256(PNG_B));
  const sources = await fixture.service.getRevisionSources({
    projectId: 'project-a', imageIds: [revisedId, original]
  });
  assert.deepEqual(sources.map((item) => item.imageId), [revisedId, original]);
  await expectCode(fixture.service.getRevisionSources({
    projectId: 'project-a', imageIds: [original, original]
  }), 'INVALID_GALLERY_SELECTION');
  await expectCode(fixture.service.getRevisionSources({
    projectId: 'project-a',
    imageIds: Array.from(
      { length: MAX_GALLERY_IMAGE_BATCH_ITEMS + 1 },
      (_, index) => imageId(`too-many-${index}`)
    )
  }), 'INVALID_GALLERY_SELECTION');
});

test('current selection replays one operation id and rejects reusing it for another history version', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('idempotent-current-selection');
  const outputPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, outputPath.split('/'), PNG_B);
  await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1,
      imageId: revisedId,
      assetId: 'CHAR-001-EP1',
      assetName: '赵婉',
      assetType: 'characters',
      parentImageId: original,
      backend: 'builtin',
      status: 'pending_review',
      outputPath,
      usedPrompt: '幂等切换主图',
      promptSource: 'exact',
      revisionInstruction: '验证切换重放',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T03:10:00.000Z'
    }
  });
  const operationId = '0123456789abcdef0123456789abcdef';

  const first = await fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId
  });
  const replay = await fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId
  });
  assert.deepEqual(replay, first);
  await expectCode(fixture.service.setCurrent({
    projectId: 'project-a', imageId: original, operationId
  }), 'GALLERY_CURRENT_OPERATION_CONFLICT');

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root }),
    clock: () => new Date('2026-08-09T00:05:00.000Z')
  });
  assert.deepEqual(await restarted.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId
  }), first);
  await expectCode(restarted.setCurrent({
    projectId: 'project-a', imageId: original, operationId
  }), 'GALLERY_CURRENT_OPERATION_CONFLICT');

  const after = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  assert.equal(after.assets[0].currentImageId, revisedId);
  assert.equal(after.assets[0].versions.length, 2);
  assert.deepEqual(await readFile(join(fixture.root, ...fixture.characterPath.split('/'))), PNG_B);
});

test('current selection rejects a corrupt history version before changing pointer or output main', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('corrupt-current-selection');
  const outputPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, outputPath.split('/'), PNG_B);
  await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1,
      imageId: revisedId,
      assetId: 'CHAR-001-EP1',
      assetName: '赵婉',
      assetType: 'characters',
      parentImageId: original,
      backend: 'builtin',
      status: 'pending_review',
      outputPath,
      usedPrompt: '损坏版本不得切换',
      promptSource: 'exact',
      revisionInstruction: '验证完整性门禁',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T03:20:00.000Z'
    }
  });
  const blobPath = join(
    fixture.root,
    '.ka', 'state', 'gallery', 'blobs',
    sha256(PNG_B).slice(0, 2),
    `${sha256(PNG_B)}.png`
  );
  await writeFile(blobPath, PNG_A);
  await unlink(join(fixture.root, ...outputPath.split('/')));
  await unlink(join(fixture.root, ...fixture.scenePath.split('/')));
  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root }),
    clock: () => new Date('2026-08-09T00:05:00.000Z')
  });
  const currentPath = join(fixture.root, '.ka', 'state', 'gallery', 'current.json');
  const pointerBefore = JSON.parse(await readFile(currentPath, 'utf8'));
  const outputBefore = await readFile(join(fixture.root, ...fixture.characterPath.split('/')));

  await expectCode(restarted.setCurrent({
    projectId: 'project-a',
    imageId: revisedId,
    operationId: '11111111111111111111111111111111'
  }), 'GALLERY_VERSION_UNAVAILABLE');

  const pointerAfter = JSON.parse(await readFile(currentPath, 'utf8'));
  assert.equal(
    pointerAfter.currentByAsset['characters:CHAR-001-EP1'],
    pointerBefore.currentByAsset['characters:CHAR-001-EP1']
  );
  assert.deepEqual(
    await readFile(join(fixture.root, ...fixture.characterPath.split('/'))),
    outputBefore
  );
  const after = await restarted.list({ projectId: 'project-a', types: ['characters'] });
  assert.equal(after.assets[0].currentImageId, original);
});

test('current selection rejects already-current derived, deleted, and unregistered quarantined versions', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const derivedId = imageId('derived-group-not-primary');
  const derivedPath = `输出/资产图/返修/characters/CHAR-001-EP1/${derivedId}.png`;
  await writePng(fixture.root, derivedPath.split('/'), PNG_B);
  await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1, imageId: derivedId, assetId: 'CHAR-001-EP1', assetName: '赵婉',
      assetType: 'characters', parentImageId: original, backend: 'builtin',
      status: 'pending_review', outputPath: derivedPath, usedPrompt: '衍生组版本',
      promptSource: 'exact', revisionInstruction: '衍生版本不得成为主图',
      derivation: {
        presetId: 'character-turnaround',
        presetVersion: 1,
        presetTitle: '角色三视图',
        outputPurpose: 'turnaround'
      },
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T03:25:00.000Z'
    }
  });
  await expectCode(fixture.service.setCurrent({
    projectId: 'project-a',
    imageId: derivedId,
    operationId: operationId('derived-group-current')
  }), 'GALLERY_VERSION_NOT_HISTORY');

  const deletedId = imageId('deleted-primary-history');
  const deletedPath = `输出/资产图/返修/characters/CHAR-001-EP1/${deletedId}.png`;
  await writePng(fixture.root, deletedPath.split('/'), PNG_C);
  await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1, imageId: deletedId, assetId: 'CHAR-001-EP1', assetName: '赵婉',
      assetType: 'characters', parentImageId: original, backend: 'builtin',
      status: 'pending_review', outputPath: deletedPath, usedPrompt: '已删除主图历史',
      promptSource: 'exact', revisionInstruction: '删除后不得切换',
      file: { sha256: sha256(PNG_C), size: PNG_C.length, width: 1, height: 1 },
      createdAt: '2026-08-09T03:26:00.000Z'
    }
  });
  await fixture.service.deleteImages({
    projectId: 'project-a', imageId: deletedId, scope: 'branch'
  });
  await expectCode(fixture.service.setCurrent({
    projectId: 'project-a',
    imageId: deletedId,
    operationId: operationId('deleted-history-current')
  }), 'GALLERY_IMAGE_NOT_FOUND');

  await expectCode(fixture.service.setCurrent({
    projectId: 'project-a',
    imageId: imageId('quarantined-not-registered'),
    operationId: operationId('quarantined-current')
  }), 'GALLERY_IMAGE_NOT_FOUND');
  const after = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  assert.equal(after.assets[0].currentImageId, original);
  assert.deepEqual(
    await readFile(join(fixture.root, ...fixture.characterPath.split('/'))),
    PNG_A
  );
});

test('current selection fails closed when output main has an unexpected SHA-256', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('output-main-conflict');
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, revisionPath.split('/'), PNG_A);
  await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1,
      imageId: revisedId,
      assetId: 'CHAR-001-EP1',
      assetName: '赵婉',
      assetType: 'characters',
      parentImageId: original,
      backend: 'builtin',
      status: 'pending_review',
      outputPath: revisionPath,
      usedPrompt: '输出主图冲突',
      promptSource: 'exact',
      revisionInstruction: '验证不同哈希失败关闭',
      file: { sha256: sha256(PNG_A), size: PNG_A.length, width: 1, height: 1 },
      createdAt: '2026-08-09T03:30:00.000Z'
    }
  });
  const currentPath = join(fixture.root, '.ka', 'state', 'gallery', 'current.json');
  const outputMainPath = join(fixture.root, ...fixture.characterPath.split('/'));
  await writeFile(outputMainPath, PNG_B);

  await expectCode(fixture.service.setCurrent({
    projectId: 'project-a',
    imageId: revisedId,
    operationId: '22222222222222222222222222222222'
  }), 'GALLERY_CURRENT_OUTPUT_CONFLICT');

  const pointer = JSON.parse(await readFile(currentPath, 'utf8'));
  assert.equal(pointer.currentByAsset['characters:CHAR-001-EP1'], original);
  assert.deepEqual(await readFile(outputMainPath), PNG_B);
  const after = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  assert.equal(after.assets[0].currentImageId, original);
});

test('current selection rejects an external output replacement even when it matches the selected history bytes', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('matching-foreign-output');
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, revisionPath.split('/'), PNG_B);
  await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1, imageId: revisedId, assetId: 'CHAR-001-EP1', assetName: '赵婉',
      assetType: 'characters', parentImageId: original, backend: 'builtin',
      status: 'pending_review', outputPath: revisionPath, usedPrompt: '同 SHA 外部替换',
      promptSource: 'exact', revisionInstruction: '不得接管外部输出',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T03:40:00.000Z'
    }
  });
  const output = join(fixture.root, ...fixture.characterPath.split('/'));
  const replacement = `${output}.replacement`;
  await writeFile(replacement, PNG_B);
  await unlink(output);
  await rename(replacement, output);

  await expectCode(fixture.service.setCurrent({
    projectId: 'project-a',
    imageId: revisedId,
    operationId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  }), 'GALLERY_CURRENT_OUTPUT_CONFLICT');
  assert.deepEqual(await readFile(output), PNG_B);
  const pointer = JSON.parse(await readFile(galleryPaths(fixture.root).current, 'utf8'));
  assert.equal(pointer.currentByAsset['characters:CHAR-001-EP1'], original);
});

test('current selection preserves a same-byte external output replaced after durable ownership read', async (t) => {
  let output = null;
  let externalIdentity = null;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage !== 'before_current_output_initial_capture') return;
        const replacement = `${output}.external`;
        await writeFile(replacement, PNG_A);
        await unlink(output);
        await rename(replacement, output);
        externalIdentity = await lstat(output, { bigint: true });
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  output = join(fixture.root, ...fixture.characterPath.split('/'));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('durable-current-output-race');
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, revisionPath.split('/'), PNG_B);
  const registration = await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1, imageId: revisedId, assetId: 'CHAR-001-EP1', assetName: '赵婉',
      assetType: 'characters', parentImageId: original, backend: 'builtin',
      status: 'pending_review', outputPath: revisionPath, usedPrompt: 'durable identity race',
      promptSource: 'exact', revisionInstruction: 'preserve a late external replacement',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T03:42:00.000Z'
    }
  });

  await expectCode(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId,
    operationId: operationId('durable-current-output-race')
  }), 'GALLERY_CURRENT_OUTPUT_CONFLICT');

  assert.ok(externalIdentity);
  const retainedIdentity = await lstat(output, { bigint: true });
  assert.equal(retainedIdentity.dev, externalIdentity.dev);
  assert.equal(retainedIdentity.ino, externalIdentity.ino);
  assert.deepEqual(await readFile(output), PNG_A);
  const pointer = JSON.parse(await readFile(galleryPaths(fixture.root).current, 'utf8'));
  assert.equal(pointer.currentByGroup[registration.groupId], original);
  await assert.rejects(readFile(galleryPaths(fixture.root).currentPublication), { code: 'ENOENT' });
});

test('normal binding cannot turn a reviewed current version into legacy output reconciliation', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('reviewed-current-before-binding');
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, revisionPath.split('/'), PNG_B);
  await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1, imageId: revisedId, assetId: 'CHAR-001-EP1', assetName: '赵婉',
      assetType: 'characters', parentImageId: original, backend: 'builtin',
      status: 'pending_review', outputPath: revisionPath, usedPrompt: '绑定前已审核 current',
      promptSource: 'exact', revisionInstruction: '保持正常 v6 状态',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T03:45:00.000Z'
    }
  });
  await fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId,
    operationId: operationId('reviewed-current-before-binding')
  });

  const importId = '1234567890abcdef1234567890abcdef';
  const stagedPath = '.ka/state/gallery/import-staging/binding-after-review.png';
  await writePng(fixture.root, stagedPath.split('/'), PNG_C);
  await fixture.service.importExternalImage({
    projectId: 'project-a', importId, sourceName: '正常绑定.png',
    normalizedSourcePath: stagedPath
  });
  await fixture.service.bindExternalAsset({
    projectId: 'project-a', externalAssetId: `external-${importId}`,
    target: {
      assetKey: 'characters:CHAR-001-EP1', assetType: 'characters',
      assetId: 'CHAR-001-EP1', assetName: '赵婉'
    }
  });

  const output = join(fixture.root, ...fixture.characterPath.split('/'));
  const replacement = `${output}.replacement`;
  await writeFile(replacement, PNG_A);
  await unlink(output);
  await rename(replacement, output);
  await expectCode(fixture.service.setCurrent({
    projectId: 'project-a', imageId: original,
    operationId: operationId('binding-must-not-enable-legacy-reconciliation')
  }), 'GALLERY_CURRENT_OUTPUT_CONFLICT');
  assert.deepEqual(await readFile(output), PNG_A);
  const pointer = JSON.parse(await readFile(galleryPaths(fixture.root).current, 'utf8'));
  assert.equal(pointer.currentByAsset['characters:CHAR-001-EP1'], revisedId);
  assert.equal(pointer.legacyUnsyncedOutputByGroup[
    before.assets[0].groupId
  ], undefined);
});

test('current selection rolls back its owned output write when current persistence fails', async (t) => {
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage === 'before_current_persist') {
          throw new Error('injected current persistence failure');
        }
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('current-persistence-rollback');
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, revisionPath.split('/'), PNG_B);
  await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1,
      imageId: revisedId,
      assetId: 'CHAR-001-EP1',
      assetName: '赵婉',
      assetType: 'characters',
      parentImageId: original,
      backend: 'builtin',
      status: 'pending_review',
      outputPath: revisionPath,
      usedPrompt: '持久化失败回滚',
      promptSource: 'exact',
      revisionInstruction: '验证精确输出回滚',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T03:40:00.000Z'
    }
  });
  const outputMainPath = join(fixture.root, ...fixture.characterPath.split('/'));

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a',
    imageId: revisedId,
    operationId: '33333333333333333333333333333333'
  }), /injected current persistence failure/u);

  const pointer = JSON.parse(await readFile(
    join(fixture.root, '.ka', 'state', 'gallery', 'current.json'),
    'utf8'
  ));
  assert.equal(pointer.currentByAsset['characters:CHAR-001-EP1'], original);
  assert.deepEqual(await readFile(outputMainPath), PNG_A);
  const after = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  assert.equal(after.assets[0].currentImageId, original);
  assert.equal(after.assets[0].pendingReviewCount, 1);
});

test('current pointer commit rejects a same-bytes output replacement at before_current_persist', async (t) => {
  let output = null;
  let externalIdentity = null;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage !== 'before_current_persist') return;
        const replacement = `${output}.external`;
        await writeFile(replacement, PNG_B);
        await unlink(output);
        await rename(replacement, output);
        externalIdentity = await lstat(output, { bigint: true });
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  output = join(fixture.root, ...fixture.characterPath.split('/'));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const { revisedId, registration } = await registerPrimaryRevision(fixture, {
    label: 'current-pointer-same-byte-precommit-replacement',
    original
  });

  await expectCode(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId,
    operationId: operationId('current-pointer-same-byte-precommit-replacement')
  }), 'GALLERY_CURRENT_OUTPUT_CONFLICT');

  assert.ok(externalIdentity);
  const retained = await lstat(output, { bigint: true });
  assert.equal(retained.ino, externalIdentity.ino);
  assert.deepEqual(await readFile(output), PNG_B);
  const pointer = JSON.parse(await readFile(galleryPaths(fixture.root).current, 'utf8'));
  assert.equal(pointer.currentByGroup[registration.groupId], original);
  assert.equal(pointer.outputIdentityByGroup[registration.groupId], undefined);
  assert.equal(pointer.unownedOutputByGroup[registration.groupId], original);
});

test('current pointer commit rejects an invalid output replacement at before_current_persist', async (t) => {
  const invalid = Buffer.from('not-a-png');
  let output = null;
  let externalIdentity = null;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage !== 'before_current_persist') return;
        const replacement = `${output}.invalid`;
        await writeFile(replacement, invalid);
        await unlink(output);
        await rename(replacement, output);
        externalIdentity = await lstat(output, { bigint: true });
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  output = join(fixture.root, ...fixture.characterPath.split('/'));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const { revisedId, registration } = await registerPrimaryRevision(fixture, {
    label: 'current-pointer-invalid-precommit-replacement',
    original
  });

  await expectCode(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId,
    operationId: operationId('current-pointer-invalid-precommit-replacement')
  }), 'GALLERY_CURRENT_OUTPUT_CONFLICT');

  const retained = await lstat(output, { bigint: true });
  assert.equal(retained.ino, externalIdentity.ino);
  assert.deepEqual(await readFile(output), invalid);
  const pointer = JSON.parse(await readFile(galleryPaths(fixture.root).current, 'utf8'));
  assert.equal(pointer.currentByGroup[registration.groupId], original);
  assert.equal(pointer.outputIdentityByGroup[registration.groupId], undefined);
  assert.equal(pointer.unownedOutputByGroup[registration.groupId], original);
});

test('current selection rollback never deletes a concurrent output replacement it does not own', async (t) => {
  let outputMainPath = null;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage !== 'after_output_publish') return;
        const competitor = `${outputMainPath}.competitor`;
        await writeFile(competitor, PNG_C);
        await unlink(outputMainPath);
        await rename(competitor, outputMainPath);
        throw new Error('injected concurrent output replacement');
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  outputMainPath = join(fixture.root, ...fixture.characterPath.split('/'));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('concurrent-output-ownership');
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, revisionPath.split('/'), PNG_B);
  await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1,
      imageId: revisedId,
      assetId: 'CHAR-001-EP1',
      assetName: '赵婉',
      assetType: 'characters',
      parentImageId: original,
      backend: 'builtin',
      status: 'pending_review',
      outputPath: revisionPath,
      usedPrompt: '并发输出所有权',
      promptSource: 'exact',
      revisionInstruction: '不得误删竞争者产物',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T03:50:00.000Z'
    }
  });

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a',
    imageId: revisedId,
    operationId: '44444444444444444444444444444444'
  }), /injected concurrent output replacement/u);

  assert.deepEqual(await readFile(outputMainPath), PNG_C);
  const pointer = JSON.parse(await readFile(
    join(fixture.root, '.ka', 'state', 'gallery', 'current.json'),
    'utf8'
  ));
  assert.equal(pointer.currentByAsset['characters:CHAR-001-EP1'], original);
  const groupId = pointer.primaryGroupByAsset['characters:CHAR-001-EP1'];
  assert.equal(pointer.unownedOutputByGroup[groupId], original);
  assert.equal(pointer.outputIdentityByGroup[groupId], undefined);
  await assert.rejects(
    readFile(galleryPaths(fixture.root).currentPublication),
    { code: 'ENOENT' }
  );
});

test('recovery rolls back an output-published crash before the current pointer commit', async (t) => {
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage !== 'after_output_publish') return;
        const error = new Error('simulated process crash after output publication');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('recover-output-published-crash');
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, revisionPath.split('/'), PNG_B);
  await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1, imageId: revisedId, assetId: 'CHAR-001-EP1', assetName: '赵婉',
      assetType: 'characters', parentImageId: original, backend: 'builtin',
      status: 'pending_review', outputPath: revisionPath, usedPrompt: '输出发布崩溃恢复',
      promptSource: 'exact', revisionInstruction: '恢复时回滚未提交输出',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T04:00:00.000Z'
    }
  });
  const operationId = '55555555555555555555555555555555';
  const outputMainPath = join(fixture.root, ...fixture.characterPath.split('/'));

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId
  }), /simulated process crash after output publication/u);
  assert.deepEqual(await readFile(outputMainPath), PNG_B);

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root }),
    clock: () => new Date('2026-08-09T00:10:00.000Z')
  });
  const recovered = await restarted.list({ projectId: 'project-a', types: ['characters'] });
  assert.equal(recovered.assets[0].currentImageId, original);
  assert.equal(recovered.assets[0].pendingReviewCount, 1);
  assert.deepEqual(await readFile(outputMainPath), PNG_A);

  await restarted.setCurrent({ projectId: 'project-a', imageId: revisedId, operationId });
  assert.deepEqual(await readFile(outputMainPath), PNG_B);
});

test('automatic current recovery can re-crash and resume its exact cleanup on the next service', async (t) => {
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage !== 'after_output_publish') return;
        const error = new Error('simulated initial current publication crash');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const { revisedId } = await registerPrimaryRevision(fixture, {
    label: 'automatic-current-recovery-recrash',
    original
  });

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId,
    operationId: operationId('automatic-current-recovery-recrash')
  }), /initial current publication crash/u);

  const crashingRecovery = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root }),
    dependencies: {
      currentVersionFault: async (stage, payload) => {
        if (stage !== 'after_current_cleanup_move_before_identity_journal'
          || payload.kind !== 'published') return;
        const error = new Error('simulated automatic current recovery re-crash');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  await assert.rejects(
    crashingRecovery.list({ projectId: 'project-a', types: ['characters'] }),
    /automatic current recovery re-crash/u
  );
  const interruptedJournal = JSON.parse(await readFile(
    galleryPaths(fixture.root).currentPublication,
    'utf8'
  ));
  assert.equal(interruptedJournal.cleanup.phase, 'acquiring');
  assert.equal(interruptedJournal.cleanup.kind, 'published');

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  const recovered = await restarted.list({ projectId: 'project-a', types: ['characters'] });
  assert.equal(recovered.assets[0].currentImageId, original);
  assert.deepEqual(
    await readFile(join(fixture.root, ...fixture.characterPath.split('/'))),
    PNG_A
  );
  await assert.rejects(
    readFile(galleryPaths(fixture.root).currentPublication),
    { code: 'ENOENT' }
  );
});

test('recovery claims an exact current candidate moved before target identity journaling', async (t) => {
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage !== 'after_current_output_namespace_install_before_target_identity_capture') return;
        const error = new Error('simulated crash in current namespace identity window');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('recover-current-namespace-identity-window');
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, revisionPath.split('/'), PNG_B);
  await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1, imageId: revisedId, assetId: 'CHAR-001-EP1', assetName: '赵婉',
      assetType: 'characters', parentImageId: original, backend: 'builtin',
      status: 'pending_review', outputPath: revisionPath, usedPrompt: 'namespace identity crash',
      promptSource: 'exact', revisionInstruction: 'recover exact moved candidate',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T04:05:00.000Z'
    }
  });
  const operationId = '56565656565656565656565656565656';
  const outputMainPath = join(fixture.root, ...fixture.characterPath.split('/'));

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId
  }), /current namespace identity window/u);
  const rawJournal = JSON.parse(await readFile(
    join(fixture.root, '.ka', 'state', 'gallery', 'current-publication.json'),
    'utf8'
  ));
  assert.equal(rawJournal.phase, 'output_installing');
  assert.equal(rawJournal.publishedIdentity, null);

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  const recovered = await restarted.list({ projectId: 'project-a', types: ['characters'] });
  assert.equal(recovered.assets[0].currentImageId, original);
  assert.deepEqual(await readFile(outputMainPath), PNG_A);
});

test('recovery ignores a recreated candidate path when the installed target is still exact', async (t) => {
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage !== 'after_current_output_namespace_install_before_target_identity_capture') return;
        const error = new Error('simulated crash before current target identity capture');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const { revisedId } = await registerPrimaryRevision(fixture, {
    label: 'current-recreated-candidate-after-install',
    original,
    bytes: PNG_B,
    createdAt: '2026-08-09T04:05:15.000Z'
  });
  const requestId = operationId('current-recreated-candidate-after-install');
  const paths = galleryPaths(fixture.root);
  const output = join(fixture.root, ...fixture.characterPath.split('/'));

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId: requestId
  }), /before current target identity capture/u);
  const journal = JSON.parse(await readFile(paths.currentPublication, 'utf8'));
  assert.equal(journal.phase, 'output_installing');
  assert.equal(journal.publishedIdentity, null);
  const candidate = join(fixture.root, ...journal.candidatePath.split('/'));
  await writeFile(candidate, PNG_B);
  const externalIdentity = await lstat(candidate, { bigint: true });

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  const recovered = await restarted.list({ projectId: 'project-a', types: ['characters'] });

  assert.equal(recovered.assets[0].currentImageId, original);
  assert.deepEqual(await readFile(output), PNG_A);
  const retained = await lstat(candidate, { bigint: true });
  assert.equal(retained.dev, externalIdentity.dev);
  assert.equal(retained.ino, externalIdentity.ino);
  assert.deepEqual(await readFile(candidate), PNG_B);
  await assert.rejects(readFile(paths.currentPublication), { code: 'ENOENT' });
});

test('recovery preserves an invalid file recreated at an emptied candidate path', async (t) => {
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage !== 'after_current_output_namespace_install_before_target_identity_capture') return;
        const error = new Error('simulated crash before invalid candidate-path recreation');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const { revisedId } = await registerPrimaryRevision(fixture, {
    label: 'current-invalid-recreated-candidate-after-install',
    original,
    bytes: PNG_B,
    createdAt: '2026-08-09T04:05:20.000Z'
  });
  const requestId = operationId('current-invalid-recreated-candidate-after-install');
  const paths = galleryPaths(fixture.root);
  const output = join(fixture.root, ...fixture.characterPath.split('/'));

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId: requestId
  }), /invalid candidate-path recreation/u);
  const journal = JSON.parse(await readFile(paths.currentPublication, 'utf8'));
  const candidate = join(fixture.root, ...journal.candidatePath.split('/'));
  const invalid = Buffer.from('external invalid candidate');
  await writeFile(candidate, invalid);
  const externalIdentity = await lstat(candidate, { bigint: true });

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  const recovered = await restarted.list({ projectId: 'project-a', types: ['characters'] });

  assert.equal(recovered.assets[0].currentImageId, original);
  assert.deepEqual(await readFile(output), PNG_A);
  const retained = await lstat(candidate, { bigint: true });
  assert.equal(retained.dev, externalIdentity.dev);
  assert.equal(retained.ino, externalIdentity.ino);
  assert.deepEqual(await readFile(candidate), invalid);
  await assert.rejects(readFile(paths.currentPublication), { code: 'ENOENT' });
});

test('current publication preserves an external target replaced after namespace install', async (t) => {
  let output = null;
  let externalIdentity = null;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage !== 'after_current_output_namespace_install_before_target_identity_capture') return;
        const replacement = `${output}.external`;
        await writeFile(replacement, PNG_B);
        await unlink(output);
        await rename(replacement, output);
        externalIdentity = await lstat(output, { bigint: true });
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  output = join(fixture.root, ...fixture.characterPath.split('/'));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('current-installed-target-replacement');
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, revisionPath.split('/'), PNG_B);
  const registration = await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1, imageId: revisedId, assetId: 'CHAR-001-EP1', assetName: '赵婉',
      assetType: 'characters', parentImageId: original, backend: 'builtin',
      status: 'pending_review', outputPath: revisionPath, usedPrompt: 'installed target race',
      promptSource: 'exact', revisionInstruction: 'preserve a post-install external target',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T04:05:30.000Z'
    }
  });

  await expectCode(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId,
    operationId: operationId('current-installed-target-replacement')
  }), 'GALLERY_CURRENT_OUTPUT_CONFLICT');

  assert.ok(externalIdentity);
  const retainedIdentity = await lstat(output, { bigint: true });
  assert.equal(retainedIdentity.dev, externalIdentity.dev);
  assert.equal(retainedIdentity.ino, externalIdentity.ino);
  assert.deepEqual(await readFile(output), PNG_B);
  const pointer = JSON.parse(await readFile(galleryPaths(fixture.root).current, 'utf8'));
  assert.equal(pointer.currentByGroup[registration.groupId], original);
  assert.equal(pointer.outputIdentityByGroup[registration.groupId], undefined);
  assert.equal(pointer.unownedOutputByGroup[registration.groupId], original);
  await assert.rejects(readFile(galleryPaths(fixture.root).currentPublication), { code: 'ENOENT' });
});

test('recovery refreshes the exact target identity after a hard-link candidate alias retires', async (t) => {
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage !== 'after_current_output_target_identity_journaled') return;
        const error = new Error('simulated crash before candidate alias retirement identity refresh');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('recover-current-retired-link-identity');
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, revisionPath.split('/'), PNG_B);
  await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1, imageId: revisedId, assetId: 'CHAR-001-EP1', assetName: '赵婉',
      assetType: 'characters', parentImageId: original, backend: 'builtin',
      status: 'pending_review', outputPath: revisionPath, usedPrompt: 'retired link identity',
      promptSource: 'exact', revisionInstruction: 'refresh exact target identity after unlink',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T04:06:00.000Z'
    }
  });
  const paths = galleryPaths(fixture.root);

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId,
    operationId: '57575757575757575757575757575757'
  }), /candidate alias retirement identity refresh/u);
  const journal = JSON.parse(await readFile(paths.currentPublication, 'utf8'));
  await rm(join(fixture.root, ...journal.candidatePath.split('/')), { force: true });
  journal.publishedIdentity.ctimeMs -= 1;
  await writeFile(paths.currentPublication, `${JSON.stringify(journal)}\n`);

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  const recovered = await restarted.list({ projectId: 'project-a', types: ['characters'] });
  assert.equal(recovered.assets[0].currentImageId, original);
  assert.deepEqual(
    await readFile(join(fixture.root, ...fixture.characterPath.split('/'))),
    PNG_A
  );
  await assert.rejects(readFile(paths.currentPublication), { code: 'ENOENT' });
});

test('retire identity recovery ignores a replacement at the former candidate path', async (t) => {
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage !== 'after_current_output_target_identity_journaled') return;
        const error = new Error('simulated crash before candidate retire identity refresh');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const { revisedId } = await registerPrimaryRevision(fixture, {
    label: 'current-retire-identity-recreated-candidate',
    original,
    bytes: PNG_B,
    createdAt: '2026-08-09T04:06:15.000Z'
  });
  const requestId = operationId('current-retire-identity-recreated-candidate');
  const paths = galleryPaths(fixture.root);
  const output = join(fixture.root, ...fixture.characterPath.split('/'));

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId: requestId
  }), /candidate retire identity refresh/u);
  const journal = JSON.parse(await readFile(paths.currentPublication, 'utf8'));
  const candidate = join(fixture.root, ...journal.candidatePath.split('/'));
  await writeFile(candidate, PNG_B);
  const externalIdentity = await lstat(candidate, { bigint: true });
  journal.publishedIdentity.ctimeMs -= 1;
  await writeFile(paths.currentPublication, `${JSON.stringify(journal)}\n`);

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  const recovered = await restarted.list({ projectId: 'project-a', types: ['characters'] });

  assert.equal(recovered.assets[0].currentImageId, original);
  assert.deepEqual(await readFile(output), PNG_A);
  const retained = await lstat(candidate, { bigint: true });
  assert.equal(retained.dev, externalIdentity.dev);
  assert.equal(retained.ino, externalIdentity.ino);
  assert.deepEqual(await readFile(candidate), PNG_B);
  await assert.rejects(readFile(paths.currentPublication), { code: 'ENOENT' });
});

test('current candidate crash after its owner marker is recovered and retires its scaffold', async (t) => {
  let abandonedCandidatePath = null;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage, payload) => {
        if (stage !== 'after_current_candidate_identity_marker_before_journal') return;
        abandonedCandidatePath = payload.candidatePath;
        const error = new Error('simulated crash before current candidate identity journaling');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('recover-current-candidate-reservation');
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, revisionPath.split('/'), PNG_B);
  await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1, imageId: revisedId, assetId: 'CHAR-001-EP1', assetName: '赵婉',
      assetType: 'characters', parentImageId: original, backend: 'builtin',
      status: 'pending_review', outputPath: revisionPath, usedPrompt: 'candidate reservation crash',
      promptSource: 'exact', revisionInstruction: 'preserve an unjournaled candidate object',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T04:03:00.000Z'
    }
  });
  const operationId = '54545454545454545454545454545454';

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId
  }), /before current candidate identity journaling/u);
  assert.ok(abandonedCandidatePath);
  assert.deepEqual(await readFile(abandonedCandidatePath), PNG_B);
  const rawJournal = JSON.parse(await readFile(galleryPaths(fixture.root).currentPublication, 'utf8'));
  assert.equal(rawJournal.phase, 'candidate_reserving');
  assert.equal(rawJournal.candidateIdentity, null);

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  const recovered = await restarted.list({ projectId: 'project-a', types: ['characters'] });
  assert.equal(recovered.assets[0].currentImageId, original);
  if (process.platform === 'win32') {
    await assert.rejects(readFile(abandonedCandidatePath), { code: 'ENOENT' });
    await assert.rejects(readdir(join(abandonedCandidatePath, '..')), { code: 'ENOENT' });
  }

  const replay = await restarted.setCurrent({ projectId: 'project-a', imageId: revisedId, operationId });
  assert.equal(replay.currentImageId, revisedId);
  if (process.platform === 'win32') {
    await assert.rejects(readFile(abandonedCandidatePath), { code: 'ENOENT' });
  }
});

test('automatic recovery can re-crash after journaling a discovered owned candidate', async (t) => {
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage !== 'after_current_candidate_identity_marker_before_journal') return;
        const error = new Error('simulated owned candidate discovery crash');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const { revisedId } = await registerPrimaryRevision(fixture, {
    label: 'current-candidate-recovery-recrash',
    original
  });

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId,
    operationId: operationId('current-candidate-recovery-recrash')
  }), /owned candidate discovery crash/u);

  const crashingRecovery = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root }),
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage !== 'after_current_candidate_recovery_identity_journal') return;
        const error = new Error('simulated discovered candidate journal re-crash');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  await assert.rejects(
    crashingRecovery.list({ projectId: 'project-a', types: ['characters'] }),
    /discovered candidate journal re-crash/u
  );
  const paths = galleryPaths(fixture.root);
  const journal = JSON.parse(await readFile(paths.currentPublication, 'utf8'));
  assert.equal(journal.phase, 'prepared');
  assert.equal(typeof journal.candidateIdentity.inoExact, 'string');
  assert.ok(journal.candidateOwnership);

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  const recovered = await restarted.list({ projectId: 'project-a', types: ['characters'] });
  assert.equal(recovered.assets[0].currentImageId, original);
  await assert.rejects(readFile(paths.currentPublication), { code: 'ENOENT' });
});

test('current recovery preserves incomplete candidate scaffolds that have no durable owner marker', async (t) => {
  for (const faultStage of [
    'after_current_candidate_copy_before_identity_marker',
    'after_current_candidate_marker_anchor_create'
  ]) {
    await t.test(faultStage, async (subtest) => {
      let candidatePath = null;
      const fixture = await makeProject({
        dependencies: {
          currentVersionFault: async (stage, payload) => {
            if (stage === 'after_current_candidate_copy_before_identity_marker') {
              candidatePath = payload.candidatePath;
            }
            if (stage !== faultStage) return;
            const error = new Error(`simulated incomplete current candidate crash: ${faultStage}`);
            error.simulateProcessCrash = true;
            throw error;
          }
        }
      });
      subtest.after(() => rm(fixture.root, { recursive: true, force: true }));
      const before = await fixture.service.list({
        projectId: 'project-a', types: ['characters']
      });
      const original = before.assets[0].currentImageId;
      const { revisedId } = await registerPrimaryRevision(fixture, {
        label: `current-incomplete-candidate-${faultStage}`,
        original
      });
      const requestId = operationId(`current-incomplete-candidate-${faultStage}`);

      await assert.rejects(fixture.service.setCurrent({
        projectId: 'project-a', imageId: revisedId, operationId: requestId
      }), new RegExp(faultStage, 'u'));
      assert.ok(candidatePath);
      assert.deepEqual(await readFile(candidatePath), PNG_B);
      const journal = JSON.parse(await readFile(
        galleryPaths(fixture.root).currentPublication,
        'utf8'
      ));
      assert.equal(journal.phase, 'candidate_reserving');
      assert.equal(journal.candidateIdentity, null);

      const restarted = createGalleryService({
        resolveProjectRoot: async () => ({ rootPath: fixture.root })
      });
      const recovered = await restarted.list({
        projectId: 'project-a', types: ['characters']
      });
      assert.equal(recovered.assets[0].currentImageId, original);
      assert.deepEqual(await readFile(candidatePath), PNG_B);
      await assert.rejects(
        readFile(galleryPaths(fixture.root).currentPublication),
        { code: 'ENOENT' }
      );

      const replay = await restarted.setCurrent({
        projectId: 'project-a', imageId: revisedId, operationId: requestId
      });
      assert.equal(replay.currentImageId, revisedId);
      assert.deepEqual(await readFile(candidatePath), PNG_B);
    });
  }
});

test('current candidate creation never follows a swapped output directory junction', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows junction semantics only');
    return;
  }
  const outside = await mkdtemp(join(tmpdir(), 'ka-current-candidate-outside-'));
  let outputDirectory = null;
  let escapedDirectory = null;
  let candidateContainerName = null;
  let setupError = null;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage, payload) => {
        if (stage !== 'after_current_candidate_container_create' || escapedDirectory) return;
        candidateContainerName = basename(payload.containerPath);
        const nextEscapedDirectory = join(outside, 'escaped-output');
        try {
          await rename(outputDirectory, nextEscapedDirectory);
          await symlink(nextEscapedDirectory, outputDirectory, 'junction');
        } catch (error) {
          setupError = error;
          throw error;
        }
        escapedDirectory = nextEscapedDirectory;
      }
    }
  });
  t.after(() => Promise.all([
    rm(fixture.root, { recursive: true, force: true }),
    rm(outside, { recursive: true, force: true })
  ]));
  const output = join(fixture.root, ...fixture.characterPath.split('/'));
  outputDirectory = join(output, '..');
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const { revisedId } = await registerPrimaryRevision(fixture, {
    label: 'current-candidate-junction-swap',
    original
  });

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId,
    operationId: operationId('current-candidate-junction-swap')
  }), () => {
    assert.ifError(setupError);
    return true;
  });

  assert.ok(escapedDirectory);
  assert.ok(candidateContainerName);
  await assert.rejects(
    readFile(join(escapedDirectory, candidateContainerName, 'candidate.png')),
    { code: 'ENOENT' }
  );
  assert.deepEqual(
    await readFile(join(escapedDirectory, fixture.characterPath.split('/').at(-1))),
    PNG_A
  );
});

test('current rollback converges when the stable output disappears before detach', async (t) => {
  let abandonedCandidatePath = null;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage, payload) => {
        if (stage !== 'after_current_candidate_identity_marker_before_journal') return;
        abandonedCandidatePath = payload.candidatePath;
        const error = new Error('simulated pre-detach current crash');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const output = join(fixture.root, ...fixture.characterPath.split('/'));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('current-pre-detach-output-missing');
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, revisionPath.split('/'), PNG_B);
  const registration = await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1, imageId: revisedId, assetId: 'CHAR-001-EP1', assetName: '赵婉',
      assetType: 'characters', parentImageId: original, backend: 'builtin',
      status: 'pending_review', outputPath: revisionPath, usedPrompt: 'missing before detach',
      promptSource: 'exact', revisionInstruction: 'recover without inventing a backup',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T04:03:20.000Z'
    }
  });
  const requestId = operationId('current-pre-detach-output-missing');

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId: requestId
  }), /pre-detach current crash/u);
  assert.ok(abandonedCandidatePath);
  await unlink(output);

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  const recovered = await restarted.list({ projectId: 'project-a', types: ['characters'] });
  assert.equal(recovered.assets[0].currentImageId, original);
  await assert.rejects(readFile(output), { code: 'ENOENT' });
  if (process.platform === 'win32') {
    await assert.rejects(readFile(abandonedCandidatePath), { code: 'ENOENT' });
  }
  const paths = galleryPaths(fixture.root);
  const pointer = JSON.parse(await readFile(paths.current, 'utf8'));
  assert.equal(pointer.currentByGroup[registration.groupId], original);
  assert.equal(pointer.outputIdentityByGroup[registration.groupId], undefined);
  assert.equal(pointer.unownedOutputByGroup[registration.groupId], undefined);
  assert.equal(pointer.missingOutputByGroup[registration.groupId], original);
  assert.equal(pointer.legacyUnsyncedOutputByGroup[registration.groupId], undefined);
  await assert.rejects(readFile(paths.currentPublication), { code: 'ENOENT' });
});

test('current rollback journals a missing delivery before removing its publication journal', async (t) => {
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage !== 'after_current_candidate_identity_marker_before_journal') return;
        const error = new Error('simulated current candidate crash before missing rollback');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const output = join(fixture.root, ...fixture.characterPath.split('/'));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const { revisedId, registration } = await registerPrimaryRevision(fixture, {
    label: 'current-missing-rollback-state-journal',
    original
  });

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId,
    operationId: operationId('current-missing-rollback-state-journal')
  }), /candidate crash before missing rollback/u);
  await unlink(output);

  const crashingRecovery = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root }),
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage !== 'after_current_rollback_state_persist') return;
        const error = new Error('simulated crash after missing rollback state');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  await assert.rejects(
    crashingRecovery.list({ projectId: 'project-a', types: ['characters'] }),
    /crash after missing rollback state/u
  );

  const paths = galleryPaths(fixture.root);
  const pointer = JSON.parse(await readFile(paths.current, 'utf8'));
  assert.equal(pointer.currentByGroup[registration.groupId], original);
  assert.equal(pointer.outputIdentityByGroup[registration.groupId], undefined);
  assert.equal(pointer.unownedOutputByGroup[registration.groupId], undefined);
  assert.equal(pointer.legacyUnsyncedOutputByGroup[registration.groupId], undefined);
  assert.equal(pointer.missingOutputByGroup[registration.groupId], original);
  await readFile(paths.currentPublication);

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  const recovered = await restarted.list({ projectId: 'project-a', types: ['characters'] });
  assert.equal(recovered.assets[0].currentImageId, original);
  await assert.rejects(readFile(paths.currentPublication), { code: 'ENOENT' });
});

test('current rollback converges when the candidate and output parent directory both disappear', async (t) => {
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage !== 'after_current_candidate_identity_marker_before_journal') return;
        const error = new Error('simulated current candidate crash before parent removal');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const output = join(fixture.root, ...fixture.characterPath.split('/'));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const { revisedId, registration } = await registerPrimaryRevision(fixture, {
    label: 'current-missing-output-parent-recovery',
    original
  });

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId,
    operationId: operationId('current-missing-output-parent-recovery')
  }), /candidate crash before parent removal/u);
  await rm(join(output, '..'), { recursive: true });

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  const recovered = await restarted.list({ projectId: 'project-a', types: ['characters'] });
  assert.equal(recovered.assets[0].currentImageId, original);
  const paths = galleryPaths(fixture.root);
  const pointer = JSON.parse(await readFile(paths.current, 'utf8'));
  assert.equal(pointer.missingOutputByGroup[registration.groupId], original);
  assert.equal(pointer.unownedOutputByGroup[registration.groupId], undefined);
  await assert.rejects(readFile(paths.currentPublication), { code: 'ENOENT' });
});

test('current rollback normalizes an output disappearance during stable-file verification', async (t) => {
  let fixtureRoot = null;
  let output = null;
  let verificationWindowReached = false;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage === 'after_output_publish') {
          throw new Error('trigger rollback for missing stable read');
        }
        if (stage !== 'after_current_output_safety_check_before_read') return;
        verificationWindowReached = true;
        const paths = galleryPaths(fixtureRoot);
        const journal = JSON.parse(await readFile(paths.currentPublication, 'utf8'));
        const backup = join(fixtureRoot, ...journal.backupPath.split('/'));
        await Promise.all([unlink(output), unlink(backup)]);
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  fixtureRoot = fixture.root;
  output = join(fixture.root, ...fixture.characterPath.split('/'));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('current-stable-read-disappears');
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, revisionPath.split('/'), PNG_B);
  const registration = await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1, imageId: revisedId, assetId: 'CHAR-001-EP1', assetName: '赵婉',
      assetType: 'characters', parentImageId: original, backend: 'builtin',
      status: 'pending_review', outputPath: revisionPath, usedPrompt: 'missing stable read',
      promptSource: 'exact', revisionInstruction: 'normalize an ENOENT verification race',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T04:03:25.000Z'
    }
  });

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId,
    operationId: operationId('current-stable-read-disappears')
  }), /trigger rollback for missing stable read/u);

  assert.equal(verificationWindowReached, true);
  await assert.rejects(readFile(output), { code: 'ENOENT' });
  const paths = galleryPaths(fixture.root);
  const pointer = JSON.parse(await readFile(paths.current, 'utf8'));
  assert.equal(pointer.currentByGroup[registration.groupId], original);
  assert.equal(pointer.outputIdentityByGroup[registration.groupId], undefined);
  assert.equal(pointer.unownedOutputByGroup[registration.groupId], undefined);
  assert.equal(pointer.missingOutputByGroup[registration.groupId], original);
  assert.equal(pointer.legacyUnsyncedOutputByGroup[registration.groupId], undefined);
  await assert.rejects(readFile(paths.currentPublication), { code: 'ENOENT' });
});

test('current prepare never owner-marks a same-byte replacement before its first identity read', async (t) => {
  let externalCandidatePath = null;
  let externalIdentity = null;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage, payload) => {
        if (stage !== 'after_current_candidate_copy_before_path_identity') return;
        externalCandidatePath = payload.candidatePath;
        const replacement = `${externalCandidatePath}.external`;
        await writeFile(replacement, PNG_B);
        externalIdentity = await lstat(replacement, { bigint: true });
        await unlink(externalCandidatePath);
        await rename(replacement, externalCandidatePath);
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const { revisedId, registration } = await registerPrimaryRevision(fixture, {
    label: 'current-copy-identity-replacement',
    original,
    bytes: PNG_B,
    createdAt: '2026-08-09T04:03:27.000Z'
  });
  const requestId = operationId('current-copy-identity-replacement');

  await expectCode(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId: requestId
  }), 'GALLERY_CURRENT_OUTPUT_CONFLICT');

  assert.ok(externalCandidatePath);
  const retained = await lstat(externalCandidatePath, { bigint: true });
  assert.equal(retained.dev, externalIdentity.dev);
  assert.equal(retained.ino, externalIdentity.ino);
  assert.deepEqual(await readFile(externalCandidatePath), PNG_B);
  const pointerAfterConflict = JSON.parse(await readFile(galleryPaths(fixture.root).current, 'utf8'));
  assert.equal(pointerAfterConflict.currentByGroup[registration.groupId], original);

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  await restarted.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId: requestId
  });
  const recovered = await restarted.list({ projectId: 'project-a', types: ['characters'] });
  assert.equal(recovered.assets[0].currentImageId, revisedId);
  assert.deepEqual(
    await readFile(join(fixture.root, ...fixture.characterPath.split('/'))),
    PNG_B
  );
  assert.deepEqual(await readFile(externalCandidatePath), PNG_B);
});

test('current candidate never adopts a same-byte replacement after its namespace is created', async (t) => {
  let externalCandidatePath = null;
  let externalIdentity = null;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage, payload) => {
        if (stage !== 'after_current_candidate_identity_marker_before_journal') return;
        externalCandidatePath = payload.candidatePath;
        const replacement = `${externalCandidatePath}.external`;
        await writeFile(replacement, PNG_B);
        await unlink(externalCandidatePath);
        await rename(replacement, externalCandidatePath);
        externalIdentity = await lstat(externalCandidatePath, { bigint: true });
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('current-candidate-same-byte-replacement');
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, revisionPath.split('/'), PNG_B);
  const registration = await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1, imageId: revisedId, assetId: 'CHAR-001-EP1', assetName: '赵婉',
      assetType: 'characters', parentImageId: original, backend: 'builtin',
      status: 'pending_review', outputPath: revisionPath, usedPrompt: 'candidate replacement',
      promptSource: 'exact', revisionInstruction: 'never adopt another writer candidate',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T04:03:30.000Z'
    }
  });

  await expectCode(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId,
    operationId: operationId('current-candidate-same-byte-replacement')
  }), 'GALLERY_CURRENT_OUTPUT_CONFLICT');

  assert.ok(externalCandidatePath);
  assert.ok(externalIdentity);
  const retainedIdentity = await lstat(externalCandidatePath, { bigint: true });
  assert.equal(retainedIdentity.dev, externalIdentity.dev);
  assert.equal(retainedIdentity.ino, externalIdentity.ino);
  assert.deepEqual(await readFile(externalCandidatePath), PNG_B);
  assert.deepEqual(
    await readFile(join(fixture.root, ...fixture.characterPath.split('/'))),
    PNG_A
  );
  const pointer = JSON.parse(await readFile(galleryPaths(fixture.root).current, 'utf8'));
  assert.equal(pointer.currentByGroup[registration.groupId], original);
  await assert.rejects(readFile(galleryPaths(fixture.root).currentPublication), { code: 'ENOENT' });
});

test('current rollback preserves an invalid external replacement of its owned candidate', async (t) => {
  const invalid = Buffer.from('external-invalid-candidate');
  let externalCandidatePath = null;
  let externalIdentity = null;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage, payload) => {
        if (stage !== 'after_current_candidate_identity_marker_before_journal') return;
        externalCandidatePath = payload.candidatePath;
        const replacement = `${externalCandidatePath}.invalid`;
        await writeFile(replacement, invalid);
        await unlink(externalCandidatePath);
        await rename(replacement, externalCandidatePath);
        externalIdentity = await lstat(externalCandidatePath, { bigint: true });
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const { revisedId, registration } = await registerPrimaryRevision(fixture, {
    label: 'current-invalid-candidate-replacement',
    original
  });

  await expectCode(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId,
    operationId: operationId('current-invalid-candidate-replacement')
  }), 'GALLERY_CURRENT_OUTPUT_CONFLICT');

  const retained = await lstat(externalCandidatePath, { bigint: true });
  assert.equal(retained.ino, externalIdentity.ino);
  assert.deepEqual(await readFile(externalCandidatePath), invalid);
  assert.deepEqual(
    await readFile(join(fixture.root, ...fixture.characterPath.split('/'))),
    PNG_A
  );
  const pointer = JSON.parse(await readFile(galleryPaths(fixture.root).current, 'utf8'));
  assert.equal(pointer.currentByGroup[registration.groupId], original);
  await assert.rejects(
    readFile(galleryPaths(fixture.root).currentPublication),
    { code: 'ENOENT' }
  );
});

test('recovery completes an operation that crashed after the current pointer commit', async (t) => {
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage !== 'after_current_persist') return;
        const error = new Error('simulated process crash after current persistence');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('recover-current-persisted-crash');
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, revisionPath.split('/'), PNG_B);
  await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1, imageId: revisedId, assetId: 'CHAR-001-EP1', assetName: '赵婉',
      assetType: 'characters', parentImageId: original, backend: 'builtin',
      status: 'pending_review', outputPath: revisionPath, usedPrompt: 'current 提交崩溃恢复',
      promptSource: 'exact', revisionInstruction: '恢复时完成已提交切换',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T04:10:00.000Z'
    }
  });
  const operationId = '66666666666666666666666666666666';
  const outputMainPath = join(fixture.root, ...fixture.characterPath.split('/'));

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId
  }), /simulated process crash after current persistence/u);

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root }),
    clock: () => new Date('2026-08-09T00:10:00.000Z')
  });
  const replay = await restarted.setCurrent({ projectId: 'project-a', imageId: revisedId, operationId });
  assert.equal(replay.currentImageId, revisedId);
  const recovered = await restarted.list({ projectId: 'project-a', types: ['characters'] });
  assert.equal(recovered.assets[0].currentImageId, revisedId);
  assert.equal(recovered.assets[0].pendingReviewCount, 0);
  assert.deepEqual(await readFile(outputMainPath), PNG_B);
});

test('recovery commits a current pointer persisted before its phase journal', async (t) => {
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage !== 'after_current_pointer_persist_before_phase_journal') return;
        const error = new Error('simulated crash after current pointer before phase journal');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const { revisedId, registration } = await registerPrimaryRevision(fixture, {
    label: 'current-pointer-before-phase-journal',
    original
  });
  const requestId = operationId('current-pointer-before-phase-journal');

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId: requestId
  }), /after current pointer before phase journal/u);

  const paths = galleryPaths(fixture.root);
  const journal = JSON.parse(await readFile(paths.currentPublication, 'utf8'));
  assert.equal(journal.phase, 'current_persisting');
  const persisted = JSON.parse(await readFile(paths.current, 'utf8'));
  assert.equal(persisted.currentByGroup[registration.groupId], revisedId);
  assert.equal(typeof persisted.outputIdentityByGroup[registration.groupId].inoExact, 'string');

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  const replay = await restarted.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId: requestId
  });
  assert.equal(replay.currentImageId, revisedId);
  assert.deepEqual(
    await readFile(join(fixture.root, ...fixture.characterPath.split('/'))),
    PNG_B
  );
  await assert.rejects(readFile(paths.currentPublication), { code: 'ENOENT' });
});

test('post-pointer verification preserves a same-bytes external output and marks it unowned', async (t) => {
  let output = null;
  let externalIdentity = null;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage !== 'after_current_pointer_persist_before_phase_journal') return;
        const replacement = `${output}.post-pointer-external`;
        await writeFile(replacement, PNG_B);
        await unlink(output);
        await rename(replacement, output);
        externalIdentity = await lstat(output, { bigint: true });
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  output = join(fixture.root, ...fixture.characterPath.split('/'));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const { revisedId, registration } = await registerPrimaryRevision(fixture, {
    label: 'current-post-pointer-external-replacement',
    original
  });
  const requestId = operationId('current-post-pointer-external-replacement');

  await expectCode(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId: requestId
  }), 'GALLERY_CURRENT_OUTPUT_CONFLICT');

  const retained = await lstat(output, { bigint: true });
  assert.equal(retained.ino, externalIdentity.ino);
  assert.deepEqual(await readFile(output), PNG_B);
  const pointer = JSON.parse(await readFile(galleryPaths(fixture.root).current, 'utf8'));
  assert.equal(pointer.currentByGroup[registration.groupId], revisedId);
  assert.equal(pointer.outputIdentityByGroup[registration.groupId], undefined);
  assert.equal(pointer.unownedOutputByGroup[registration.groupId], revisedId);

  const replay = await fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId: requestId
  });
  assert.equal(replay.currentImageId, revisedId);
  await assert.rejects(
    readFile(galleryPaths(fixture.root).currentPublication),
    { code: 'ENOENT' }
  );
});

test('post-pointer verification records a missing stable output without claiming ownership', async (t) => {
  let output = null;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage === 'after_current_pointer_persist_before_phase_journal') {
          await unlink(output);
        }
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  output = join(fixture.root, ...fixture.characterPath.split('/'));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const { revisedId, registration } = await registerPrimaryRevision(fixture, {
    label: 'current-post-pointer-missing-output',
    original
  });
  const requestId = operationId('current-post-pointer-missing-output');

  await expectCode(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId: requestId
  }), 'GALLERY_CURRENT_OUTPUT_CONFLICT');

  await assert.rejects(readFile(output), { code: 'ENOENT' });
  const pointer = JSON.parse(await readFile(galleryPaths(fixture.root).current, 'utf8'));
  assert.equal(pointer.currentByGroup[registration.groupId], revisedId);
  assert.equal(pointer.outputIdentityByGroup[registration.groupId], undefined);
  assert.equal(pointer.unownedOutputByGroup[registration.groupId], undefined);
  assert.equal(pointer.missingOutputByGroup[registration.groupId], revisedId);
  const replay = await fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId: requestId
  });
  assert.equal(replay.currentImageId, revisedId);
});

test('legacy current state never content-claims an unowned stable output during set current', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('legacy-current-revision');
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, revisionPath.split('/'), PNG_B);
  const registration = await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1, imageId: revisedId, assetId: 'CHAR-001-EP1', assetName: '赵婉',
      assetType: 'characters', parentImageId: original, backend: 'builtin',
      status: 'pending_review', outputPath: revisionPath, usedPrompt: '旧状态迁移',
      promptSource: 'exact', revisionInstruction: '保留稳定输出路径',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T04:20:00.000Z'
    }
  });
  const paths = galleryPaths(fixture.root);
  const legacy = JSON.parse(await readFile(paths.current, 'utf8'));
  legacy.currentByAsset['characters:CHAR-001-EP1'] = revisedId;
  legacy.currentByGroup[registration.groupId] = revisedId;
  legacy.approvedImageIds = [...new Set([...legacy.approvedImageIds, revisedId])].sort();
  delete legacy.outputByGroup;
  await writeFile(paths.current, `${JSON.stringify(legacy)}\n`);
  await rm(paths.index, { force: true });

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  const migrated = await restarted.list({ projectId: 'project-a', types: ['characters'] });
  assert.equal(migrated.assets[0].currentImageId, revisedId);
  const migrationState = JSON.parse(await readFile(paths.current, 'utf8'));
  assert.equal(migrationState.legacyUnsyncedOutputByGroup[registration.groupId], revisedId);
  const importId = '234567890abcdef1234567890abcdef1';
  const stagedPath = '.ka/state/gallery/import-staging/legacy-marker-binding.png';
  await writePng(fixture.root, stagedPath.split('/'), PNG_C);
  const imported = await restarted.importExternalImage({
    projectId: 'project-a', importId, sourceName: '迁移期间绑定.png',
    normalizedSourcePath: stagedPath
  });
  await restarted.bindExternalAsset({
    projectId: 'project-a', externalAssetId: `external-${importId}`,
    target: {
      assetKey: 'characters:CHAR-001-EP1', assetType: 'characters',
      assetId: 'CHAR-001-EP1', assetName: '赵婉'
    }
  });
  const deleted = await restarted.deleteImages({
    projectId: 'project-a', imageId: imported.imageId, scope: 'branch'
  });
  await restarted.restoreTrash({
    projectId: 'project-a', deletionId: deleted.deletionId
  });
  const reboundState = JSON.parse(await readFile(paths.current, 'utf8'));
  assert.equal(reboundState.legacyUnsyncedOutputByGroup[registration.groupId], revisedId);
  await expectCode(restarted.setCurrent({
    projectId: 'project-a',
    imageId: original,
    operationId: '77777777777777777777777777777777'
  }), 'GALLERY_CURRENT_OUTPUT_CONFLICT');
  assert.deepEqual(await readFile(join(fixture.root, ...revisionPath.split('/'))), PNG_B);
  assert.deepEqual(await readFile(join(fixture.root, ...fixture.characterPath.split('/'))), PNG_A);
  const preservedState = JSON.parse(await readFile(paths.current, 'utf8'));
  assert.equal(preservedState.currentByGroup[registration.groupId], revisedId);
  assert.equal(preservedState.legacyUnsyncedOutputByGroup[registration.groupId], revisedId);
  assert.equal(preservedState.unownedOutputByGroup[registration.groupId], revisedId);
  assert.equal(preservedState.outputIdentityByGroup[registration.groupId], undefined);
});

test('recovery rejects a same-bytes replacement of the detached output backup', async (t) => {
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage !== 'after_output_detach') return;
        const error = new Error('simulated crash after output detach');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('replaced-output-backup');
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, revisionPath.split('/'), PNG_B);
  await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1, imageId: revisedId, assetId: 'CHAR-001-EP1', assetName: '赵婉',
      assetType: 'characters', parentImageId: original, backend: 'builtin',
      status: 'pending_review', outputPath: revisionPath, usedPrompt: '备份身份冲突',
      promptSource: 'exact', revisionInstruction: '拒绝同字节替换',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T04:30:00.000Z'
    }
  });
  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a',
    imageId: revisedId,
    operationId: '88888888888888888888888888888888'
  }), /simulated crash after output detach/u);
  const paths = galleryPaths(fixture.root);
  const journal = JSON.parse(await readFile(paths.currentPublication, 'utf8'));
  const backup = join(fixture.root, ...journal.backupPath.split('/'));
  const replacement = `${backup}.replacement`;
  await writeFile(replacement, PNG_A);
  await unlink(backup);
  await rename(replacement, backup);

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  await expectCode(
    restarted.list({ projectId: 'project-a', types: ['characters'] }),
    'GALLERY_CURRENT_RECOVERY_REQUIRED'
  );
  assert.deepEqual(await readFile(backup), PNG_A);
});

test('recovery restores an exact current backup moved before its identity journal', async (t) => {
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage !== 'after_current_output_backup_move_before_identity_journal') return;
        const error = new Error('simulated crash in current backup identity window');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('recover-current-backup-identity-window');
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, revisionPath.split('/'), PNG_B);
  await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1, imageId: revisedId, assetId: 'CHAR-001-EP1', assetName: '赵婉',
      assetType: 'characters', parentImageId: original, backend: 'builtin',
      status: 'pending_review', outputPath: revisionPath, usedPrompt: 'backup identity crash',
      promptSource: 'exact', revisionInstruction: 'recover exact detached current output',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T04:31:00.000Z'
    }
  });
  const output = join(fixture.root, ...fixture.characterPath.split('/'));

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId,
    operationId: '89898989898989898989898989898989'
  }), /current backup identity window/u);
  const journal = JSON.parse(await readFile(galleryPaths(fixture.root).currentPublication, 'utf8'));
  assert.equal(journal.phase, 'backup_acquiring');
  assert.equal(journal.backupIdentity, null);

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  const recovered = await restarted.list({ projectId: 'project-a', types: ['characters'] });
  assert.equal(recovered.assets[0].currentImageId, original);
  assert.deepEqual(await readFile(output), PNG_A);
});

test('recovery recognizes an exact current backup restored before its identity journal', async (t) => {
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage === 'before_current_persist') {
          throw new Error('trigger current rollback before pointer commit');
        }
        if (stage !== 'after_current_output_backup_restore_move_before_identity_journal') return;
        const error = new Error('simulated crash in current backup restore identity window');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('recover-current-backup-restore-window');
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, revisionPath.split('/'), PNG_B);
  await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1, imageId: revisedId, assetId: 'CHAR-001-EP1', assetName: '赵婉',
      assetType: 'characters', parentImageId: original, backend: 'builtin',
      status: 'pending_review', outputPath: revisionPath, usedPrompt: 'backup restore identity crash',
      promptSource: 'exact', revisionInstruction: 'recover exact restored current output',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T04:31:30.000Z'
    }
  });
  const output = join(fixture.root, ...fixture.characterPath.split('/'));

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId,
    operationId: '8b8b8b8b8b8b8b8b8b8b8b8b8b8b8b8b'
  }), /current backup restore identity window/u);
  const journal = JSON.parse(await readFile(galleryPaths(fixture.root).currentPublication, 'utf8'));
  assert.equal(journal.phase, 'backup_restoring');
  assert.deepEqual(await readFile(output), PNG_A);

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  const recovered = await restarted.list({ projectId: 'project-a', types: ['characters'] });
  assert.equal(recovered.assets[0].currentImageId, original);
  assert.deepEqual(await readFile(output), PNG_A);
});

test('recovery preserves a recreated backup after the exact prior output was restored', async (t) => {
  let backup = null;
  let externalIdentity = null;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage, payload) => {
        if (stage === 'before_current_persist') {
          throw new Error('trigger rollback before backup recreation');
        }
        if (stage === 'before_current_output_backup_restore_move') {
          backup = payload.backupPath;
          return;
        }
        if (stage !== 'after_current_output_backup_restore_move_before_identity_journal') return;
        await writeFile(backup, PNG_A);
        externalIdentity = await lstat(backup, { bigint: true });
        const error = new Error('simulated crash after exact restore and backup recreation');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const { revisedId } = await registerPrimaryRevision(fixture, {
    label: 'current-backup-recreated-after-restore',
    original,
    bytes: PNG_B,
    createdAt: '2026-08-09T04:31:35.000Z'
  });
  const requestId = operationId('current-backup-recreated-after-restore');
  const paths = galleryPaths(fixture.root);
  const output = join(fixture.root, ...fixture.characterPath.split('/'));

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId: requestId
  }), /exact restore and backup recreation/u);
  assert.ok(backup);
  assert.ok(externalIdentity);
  assert.deepEqual(await readFile(output), PNG_A);
  assert.deepEqual(await readFile(backup), PNG_A);

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  const recovered = await restarted.list({ projectId: 'project-a', types: ['characters'] });

  assert.equal(recovered.assets[0].currentImageId, original);
  assert.deepEqual(await readFile(output), PNG_A);
  const retained = await lstat(backup, { bigint: true });
  assert.equal(retained.dev, externalIdentity.dev);
  assert.equal(retained.ino, externalIdentity.ino);
  await assert.rejects(readFile(paths.currentPublication), { code: 'ENOENT' });
});

test('current rollback preserves a same-bytes backup replaced after ownership capture', async (t) => {
  let output = null;
  let backup = null;
  let externalBackupIdentity = null;
  let replacedAfterCapture = false;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage, payload) => {
        if (stage === 'before_current_persist') {
          const externalOutput = `${output}.external`;
          await writeFile(externalOutput, PNG_A);
          await unlink(output);
          await rename(externalOutput, output);
          throw new Error('trigger rollback with an externally occupied current output');
        }
        if (stage !== 'after_current_redundant_backup_identity_capture_before_cleanup') return;
        replacedAfterCapture = true;
        backup = payload.backupPath;
        const replacement = `${backup}.external`;
        await writeFile(replacement, PNG_A);
        await unlink(backup);
        await rename(replacement, backup);
        externalBackupIdentity = await lstat(backup, { bigint: true });
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const { revisedId } = await registerPrimaryRevision(fixture, {
    label: 'current-backup-replaced-after-ownership-capture',
    original,
    bytes: PNG_B,
    createdAt: '2026-08-09T04:31:40.000Z'
  });
  output = join(fixture.root, ...fixture.characterPath.split('/'));

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a',
    imageId: revisedId,
    operationId: operationId('current-backup-replaced-after-ownership-capture')
  }), /externally occupied current output/u);

  assert.equal(replacedAfterCapture, true);
  assert.ok(backup);
  assert.ok(externalBackupIdentity);
  assert.deepEqual(await readFile(output), PNG_A);
  const retained = await lstat(backup, { bigint: true });
  assert.equal(retained.dev, externalBackupIdentity.dev);
  assert.equal(retained.ino, externalBackupIdentity.ino);
  assert.deepEqual(await readFile(backup), PNG_A);
  await assert.rejects(readFile(galleryPaths(fixture.root).currentPublication), { code: 'ENOENT' });

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  const recovered = await restarted.list({ projectId: 'project-a', types: ['characters'] });
  assert.equal(recovered.assets[0].currentImageId, original);
  assert.deepEqual(await readFile(output), PNG_A);
  assert.deepEqual(await readFile(backup), PNG_A);
});

test('current rollback preserves an invalid backup replaced after ownership capture', async (t) => {
  let output = null;
  let backup = null;
  let externalBackupIdentity = null;
  const invalidBackup = Buffer.from('external invalid current backup');
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage, payload) => {
        if (stage === 'before_current_persist') {
          const externalOutput = `${output}.external`;
          await writeFile(externalOutput, PNG_A);
          await unlink(output);
          await rename(externalOutput, output);
          throw new Error('trigger rollback before invalid backup replacement');
        }
        if (stage !== 'after_current_redundant_backup_identity_capture_before_cleanup') return;
        backup = payload.backupPath;
        const replacement = `${backup}.external`;
        await writeFile(replacement, invalidBackup);
        await unlink(backup);
        await rename(replacement, backup);
        externalBackupIdentity = await lstat(backup, { bigint: true });
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const { revisedId } = await registerPrimaryRevision(fixture, {
    label: 'current-invalid-backup-after-ownership-capture',
    original,
    bytes: PNG_B,
    createdAt: '2026-08-09T04:31:45.000Z'
  });
  output = join(fixture.root, ...fixture.characterPath.split('/'));

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a',
    imageId: revisedId,
    operationId: operationId('current-invalid-backup-after-ownership-capture')
  }), /rollback before invalid backup replacement/u);

  assert.ok(backup);
  assert.ok(externalBackupIdentity);
  assert.deepEqual(await readFile(output), PNG_A);
  const retained = await lstat(backup, { bigint: true });
  assert.equal(retained.dev, externalBackupIdentity.dev);
  assert.equal(retained.ino, externalBackupIdentity.ino);
  assert.deepEqual(await readFile(backup), invalidBackup);
  await assert.rejects(readFile(galleryPaths(fixture.root).currentPublication), { code: 'ENOENT' });

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  const recovered = await restarted.list({ projectId: 'project-a', types: ['characters'] });
  assert.equal(recovered.assets[0].currentImageId, original);
  assert.deepEqual(await readFile(output), PNG_A);
  assert.deepEqual(await readFile(backup), invalidBackup);
});

test('current rollback never restores a backup through a swapped output directory junction', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows junction semantics only');
    return;
  }
  const outside = await mkdtemp(join(tmpdir(), 'ka-current-restore-outside-'));
  let outputDirectory = null;
  let escapedDirectory = null;
  let swapped = false;
  let setupError = null;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage === 'before_current_persist') {
          throw new Error('trigger rollback before junction restore');
        }
        if (stage !== 'before_current_output_backup_restore_move' || swapped) return;
        escapedDirectory = join(outside, 'escaped-output');
        try {
          await rename(outputDirectory, escapedDirectory);
          await symlink(escapedDirectory, outputDirectory, 'junction');
        } catch (error) {
          setupError = error;
          throw error;
        }
        swapped = true;
      }
    }
  });
  t.after(() => Promise.all([
    rm(fixture.root, { recursive: true, force: true }),
    rm(outside, { recursive: true, force: true })
  ]));
  const output = join(fixture.root, ...fixture.characterPath.split('/'));
  outputDirectory = join(output, '..');
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const { revisedId } = await registerPrimaryRevision(fixture, {
    label: 'current-restore-junction-swap',
    original
  });

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId,
    operationId: operationId('current-restore-junction-swap')
  }), () => {
    assert.ifError(setupError);
    return true;
  });

  assert.equal(swapped, true);
  const escapedEntries = await readdir(escapedDirectory);
  const backupName = escapedEntries.find((name) => name.endsWith('.gallery-current.previous'));
  assert.ok(backupName);
  assert.deepEqual(await readFile(join(escapedDirectory, backupName)), PNG_A);
  assert.equal(escapedEntries.includes(fixture.characterPath.split('/').at(-1)), false);
});

test('current detach preserves a same-bytes external replacement before exact acquisition', async (t) => {
  let output = null;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage !== 'before_current_output_backup_move') return;
        const replacement = `${output}.external`;
        await writeFile(replacement, PNG_A);
        await unlink(output);
        await rename(replacement, output);
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  output = join(fixture.root, ...fixture.characterPath.split('/'));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('current-backup-external-replacement');
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, revisionPath.split('/'), PNG_B);
  await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1, imageId: revisedId, assetId: 'CHAR-001-EP1', assetName: '赵婉',
      assetType: 'characters', parentImageId: original, backend: 'builtin',
      status: 'pending_review', outputPath: revisionPath, usedPrompt: 'external detach replacement',
      promptSource: 'exact', revisionInstruction: 'do not move an unowned stable output',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T04:32:00.000Z'
    }
  });

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId,
    operationId: '8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a'
  }));
  assert.deepEqual(await readFile(output), PNG_A);

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  const recovered = await restarted.list({ projectId: 'project-a', types: ['characters'] });
  assert.equal(recovered.assets[0].currentImageId, original);
  assert.deepEqual(await readFile(output), PNG_A);
  await assert.rejects(readFile(galleryPaths(fixture.root).currentPublication), { code: 'ENOENT' });
});

test('current detach never follows a swapped output directory junction outside the project root', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows junction semantics only');
    return;
  }
  const outside = await mkdtemp(join(tmpdir(), 'ka-current-detach-outside-'));
  let output = null;
  let outputDirectory = null;
  let escapedDirectory = null;
  let swapped = false;
  let setupError = null;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage !== 'before_current_output_backup_move' || swapped) return;
        escapedDirectory = join(outside, 'escaped-output');
        try {
          await rename(outputDirectory, escapedDirectory);
          await symlink(escapedDirectory, outputDirectory, 'junction');
        } catch (error) {
          setupError = error;
          throw error;
        }
        swapped = true;
      }
    }
  });
  t.after(() => Promise.all([
    rm(fixture.root, { recursive: true, force: true }),
    rm(outside, { recursive: true, force: true })
  ]));
  output = join(fixture.root, ...fixture.characterPath.split('/'));
  outputDirectory = join(output, '..');
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('current-detach-junction-swap');
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, revisionPath.split('/'), PNG_B);
  await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1, imageId: revisedId, assetId: 'CHAR-001-EP1', assetName: '赵婉',
      assetType: 'characters', parentImageId: original, backend: 'builtin',
      status: 'pending_review', outputPath: revisionPath, usedPrompt: 'junction detach guard',
      promptSource: 'exact', revisionInstruction: 'never mutate through a swapped output directory',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T04:35:10.000Z'
    }
  });

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId,
    operationId: operationId('current-detach-junction-swap')
  }), () => {
    assert.ifError(setupError);
    return true;
  });
  assert.equal(swapped, true);
  assert.deepEqual(
    await readFile(join(escapedDirectory, fixture.characterPath.split('/').at(-1))),
    PNG_A
  );
  assert.equal(
    (await readdir(escapedDirectory)).some((name) => name.endsWith('.gallery-current.previous')),
    false
  );
});

test('current rollback preserves an external output installed after its exact backup move', async (t) => {
  let output = null;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage !== 'after_current_output_backup_move_before_identity_journal') return;
        await writeFile(output, PNG_C);
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  output = join(fixture.root, ...fixture.characterPath.split('/'));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('current-external-output-after-backup-move');
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, revisionPath.split('/'), PNG_B);
  const registration = await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1, imageId: revisedId, assetId: 'CHAR-001-EP1', assetName: '赵婉',
      assetType: 'characters', parentImageId: original, backend: 'builtin',
      status: 'pending_review', outputPath: revisionPath, usedPrompt: 'post-backup external',
      promptSource: 'exact', revisionInstruction: 'preserve external output after detach',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T04:32:30.000Z'
    }
  });

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId,
    operationId: '8d8d8d8d8d8d8d8d8d8d8d8d8d8d8d8d'
  }));
  assert.deepEqual(await readFile(output), PNG_C);
  const paths = galleryPaths(fixture.root);
  const state = JSON.parse(await readFile(paths.current, 'utf8'));
  assert.equal(state.currentByGroup[registration.groupId], original);
  assert.equal(state.unownedOutputByGroup[registration.groupId], original);
  assert.equal(state.outputIdentityByGroup[registration.groupId], undefined);
  await assert.rejects(readFile(paths.currentPublication), { code: 'ENOENT' });

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  const recovered = await restarted.list({ projectId: 'project-a', types: ['characters'] });
  assert.equal(recovered.assets[0].currentImageId, original);
  assert.deepEqual(await readFile(output), PNG_C);
});

test('current detach never overwrites a concurrently occupied backup namespace', async (t) => {
  let externalBackupPath = null;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage, payload) => {
        if (stage !== 'before_current_output_backup_move') return;
        externalBackupPath = payload.backupPath;
        await writeFile(externalBackupPath, PNG_C);
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('current-backup-namespace-occupied');
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, revisionPath.split('/'), PNG_B);
  await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1, imageId: revisedId, assetId: 'CHAR-001-EP1', assetName: '赵婉',
      assetType: 'characters', parentImageId: original, backend: 'builtin',
      status: 'pending_review', outputPath: revisionPath, usedPrompt: 'occupied backup namespace',
      promptSource: 'exact', revisionInstruction: 'never replace an external backup path',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T04:33:00.000Z'
    }
  });
  const output = join(fixture.root, ...fixture.characterPath.split('/'));

  let rejection;
  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId,
    operationId: '8c8c8c8c8c8c8c8c8c8c8c8c8c8c8c8c'
  }), (error) => {
    rejection = error;
    return true;
  });
  assert.ok(externalBackupPath, `backup acquisition was not reached: ${rejection?.code} ${rejection?.message}`);
  assert.deepEqual(await readFile(output), PNG_A);
  assert.deepEqual(await readFile(externalBackupPath), PNG_C);
  await assert.rejects(readFile(galleryPaths(fixture.root).currentPublication), { code: 'ENOENT' });
});

test('committed recovery preserves a same-bytes external output and completes current replay', async (t) => {
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage !== 'after_current_persist') return;
        const error = new Error('simulated committed crash for identity replacement');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('replaced-published-output');
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, revisionPath.split('/'), PNG_B);
  await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1, imageId: revisedId, assetId: 'CHAR-001-EP1', assetName: '赵婉',
      assetType: 'characters', parentImageId: original, backend: 'builtin',
      status: 'pending_review', outputPath: revisionPath, usedPrompt: '已提交输出身份冲突',
      promptSource: 'exact', revisionInstruction: '恢复时验证发布身份',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T04:40:00.000Z'
    }
  });
  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a',
    imageId: revisedId,
    operationId: '99999999999999999999999999999999'
  }), /simulated committed crash for identity replacement/u);
  const output = join(fixture.root, ...fixture.characterPath.split('/'));
  const replacement = `${output}.replacement`;
  await writeFile(replacement, PNG_B);
  await unlink(output);
  await rename(replacement, output);

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  const recovered = await restarted.list({ projectId: 'project-a', types: ['characters'] });
  assert.equal(recovered.assets[0].currentImageId, revisedId);
  assert.deepEqual(await readFile(output), PNG_B);
  const state = JSON.parse(await readFile(galleryPaths(fixture.root).current, 'utf8'));
  const groupId = state.primaryGroupByAsset['characters:CHAR-001-EP1'];
  assert.equal(
    state.legacyUnsyncedOutputByGroup[groupId],
    revisedId,
    JSON.stringify({ groupId, legacy: state.legacyUnsyncedOutputByGroup })
  );
  assert.equal(state.outputIdentityByGroup?.[groupId], undefined);
  assert.equal(state.unownedOutputByGroup?.[groupId], revisedId);
  const replay = await restarted.setCurrent({
    projectId: 'project-a', imageId: revisedId,
    operationId: '99999999999999999999999999999999'
  });
  assert.equal(replay.currentImageId, revisedId);
  await expectCode(restarted.setCurrent({
    projectId: 'project-a', imageId: original,
    operationId: '9d9d9d9d9d9d9d9d9d9d9d9d9d9d9d9d'
  }), 'GALLERY_CURRENT_OUTPUT_CONFLICT');
  assert.deepEqual(await readFile(output), PNG_B);
  await assert.rejects(readFile(galleryPaths(fixture.root).currentPublication), { code: 'ENOENT' });
});

test('committed recovery preserves an invalid external output and records it as unowned', async (t) => {
  const invalid = Buffer.from('external-invalid-current-output');
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage !== 'after_current_persist') return;
        const error = new Error('simulated committed crash before invalid replacement');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const { revisedId, registration } = await registerPrimaryRevision(fixture, {
    label: 'current-committed-invalid-output',
    original
  });
  const requestId = operationId('current-committed-invalid-output');

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId: requestId
  }), /committed crash before invalid replacement/u);
  const output = join(fixture.root, ...fixture.characterPath.split('/'));
  const replacement = `${output}.invalid`;
  await writeFile(replacement, invalid);
  await unlink(output);
  await rename(replacement, output);
  const externalIdentity = await lstat(output, { bigint: true });

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  const replay = await restarted.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId: requestId
  });
  assert.equal(replay.currentImageId, revisedId);
  const retained = await lstat(output, { bigint: true });
  assert.equal(retained.ino, externalIdentity.ino);
  assert.deepEqual(await readFile(output), invalid);
  const state = JSON.parse(await readFile(galleryPaths(fixture.root).current, 'utf8'));
  assert.equal(state.currentByGroup[registration.groupId], revisedId);
  assert.equal(state.outputIdentityByGroup[registration.groupId], undefined);
  assert.equal(state.unownedOutputByGroup[registration.groupId], revisedId);
  await assert.rejects(
    readFile(galleryPaths(fixture.root).currentPublication),
    { code: 'ENOENT' }
  );
});

test('committed recovery rechecks output ownership after cleanup fault boundaries', async (t) => {
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage !== 'after_current_persist') return;
        const error = new Error('simulated committed crash before recovery cleanup');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const { revisedId, registration } = await registerPrimaryRevision(fixture, {
    label: 'current-recovery-cleanup-output-replacement',
    original
  });
  const requestId = operationId('current-recovery-cleanup-output-replacement');

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId: requestId
  }), /committed crash before recovery cleanup/u);

  const output = join(fixture.root, ...fixture.characterPath.split('/'));
  let externalIdentity = null;
  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root }),
    dependencies: {
      currentVersionFault: async (stage, payload) => {
        if (stage !== 'after_current_cleanup_delete_before_journal'
          || payload.kind !== 'backup' || externalIdentity) return;
        const replacement = `${output}.recovery-cleanup-external`;
        await writeFile(replacement, PNG_B);
        await unlink(output);
        await rename(replacement, output);
        externalIdentity = await lstat(output, { bigint: true });
      }
    }
  });
  const replay = await restarted.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId: requestId
  });

  assert.equal(replay.currentImageId, revisedId);
  assert.ok(externalIdentity);
  const retained = await lstat(output, { bigint: true });
  assert.equal(retained.ino, externalIdentity.ino);
  const state = JSON.parse(await readFile(galleryPaths(fixture.root).current, 'utf8'));
  assert.equal(state.currentByGroup[registration.groupId], revisedId);
  assert.equal(state.outputIdentityByGroup[registration.groupId], undefined);
  assert.equal(state.unownedOutputByGroup[registration.groupId], revisedId);
  await assert.rejects(
    readFile(galleryPaths(fixture.root).currentPublication),
    { code: 'ENOENT' }
  );
});

test('current operation replay completes publication cleanup before returning its receipt', async (t) => {
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage !== 'after_current_operation_receipt') return;
        const error = new Error('simulated crash after current operation receipt');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('current-operation-cleanup-replay');
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, revisionPath.split('/'), PNG_B);
  await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1, imageId: revisedId, assetId: 'CHAR-001-EP1', assetName: '赵婉',
      assetType: 'characters', parentImageId: original, backend: 'builtin',
      status: 'pending_review', outputPath: revisionPath, usedPrompt: 'operation cleanup replay',
      promptSource: 'exact', revisionInstruction: 'recover receipt-first cleanup',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T04:41:00.000Z'
    }
  });
  const operationId = '9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a';

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId
  }), /after current operation receipt/u);
  await readFile(galleryPaths(fixture.root).currentPublication);

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  const replay = await restarted.setCurrent({ projectId: 'project-a', imageId: revisedId, operationId });
  assert.equal(replay.currentImageId, revisedId);
  const state = JSON.parse(await readFile(galleryPaths(fixture.root).current, 'utf8'));
  const groupId = state.primaryGroupByAsset['characters:CHAR-001-EP1'];
  assert.equal(typeof state.outputIdentityByGroup?.[groupId]?.inoExact, 'string');
  assert.equal(state.unownedOutputByGroup?.[groupId], undefined);
  await assert.rejects(readFile(galleryPaths(fixture.root).currentPublication), { code: 'ENOENT' });
});

test('current success verifies exact output ownership after the operation receipt fault boundary', async (t) => {
  let output = null;
  let externalIdentity = null;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage !== 'after_current_operation_receipt') return;
        const replacement = `${output}.after-receipt-external`;
        await writeFile(replacement, PNG_B);
        await unlink(output);
        await rename(replacement, output);
        externalIdentity = await lstat(output, { bigint: true });
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  output = join(fixture.root, ...fixture.characterPath.split('/'));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const { revisedId, registration } = await registerPrimaryRevision(fixture, {
    label: 'current-operation-receipt-output-replacement',
    original
  });
  const requestId = operationId('current-operation-receipt-output-replacement');

  await expectCode(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId: requestId
  }), 'GALLERY_CURRENT_OUTPUT_CONFLICT');
  const retained = await lstat(output, { bigint: true });
  assert.equal(retained.ino, externalIdentity.ino);
  assert.deepEqual(await readFile(output), PNG_B);
  await readFile(galleryPaths(fixture.root).currentPublication);

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  const replay = await restarted.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId: requestId
  });
  assert.equal(replay.currentImageId, revisedId);
  const state = JSON.parse(await readFile(galleryPaths(fixture.root).current, 'utf8'));
  assert.equal(state.currentByGroup[registration.groupId], revisedId);
  assert.equal(state.outputIdentityByGroup[registration.groupId], undefined);
  assert.equal(state.unownedOutputByGroup[registration.groupId], revisedId);
  await assert.rejects(
    readFile(galleryPaths(fixture.root).currentPublication),
    { code: 'ENOENT' }
  );
});

test('current operation replay retires an owner scaffold interrupted after its marker move', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows exact owner-scaffold retirement only');
    return;
  }
  let candidateContainer = null;
  let retirementPath = null;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage, payload) => {
        if (stage === 'after_current_candidate_identity_marker_before_journal') {
          candidateContainer = join(payload.candidatePath, '..');
          return;
        }
        if (stage !== 'current_after_owned_candidate_marker_retire') return;
        retirementPath = payload.retirementPath;
        const error = new Error('simulated crash after current owner marker retirement move');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const { revisedId } = await registerPrimaryRevision(fixture, {
    label: 'current-owner-scaffold-retirement-replay',
    original
  });
  const requestId = operationId('current-owner-scaffold-retirement-replay');

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId: requestId
  }), /current owner marker retirement move/u);
  assert.ok(candidateContainer);
  assert.ok(retirementPath);
  await lstat(candidateContainer);
  await lstat(retirementPath);

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  const replay = await restarted.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId: requestId
  });
  assert.equal(replay.currentImageId, revisedId);
  await assert.rejects(lstat(candidateContainer), { code: 'ENOENT' });
  await assert.rejects(lstat(retirementPath), { code: 'ENOENT' });
  await assert.rejects(
    readFile(galleryPaths(fixture.root).currentPublication),
    { code: 'ENOENT' }
  );
});

test('current cleanup replays an exact backup moved before its cleanup identity journal', async (t) => {
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage, payload) => {
        if (stage !== 'after_current_cleanup_move_before_identity_journal'
          || payload.kind !== 'backup') return;
        const error = new Error('simulated crash in current cleanup identity window');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('current-backup-cleanup-identity-window');
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, revisionPath.split('/'), PNG_B);
  await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1, imageId: revisedId, assetId: 'CHAR-001-EP1', assetName: '赵婉',
      assetType: 'characters', parentImageId: original, backend: 'builtin',
      status: 'pending_review', outputPath: revisionPath, usedPrompt: 'backup cleanup crash',
      promptSource: 'exact', revisionInstruction: 'replay exact cleanup acquisition',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T04:41:30.000Z'
    }
  });
  const operationId = '9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c9c';

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId
  }), /current cleanup identity window/u);
  const paths = galleryPaths(fixture.root);
  const journal = JSON.parse(await readFile(paths.currentPublication, 'utf8'));
  assert.equal(journal.cleanup.phase, 'acquiring');
  const discard = join(fixture.root, ...journal.cleanup.discardPath.split('/'));
  assert.deepEqual(await readFile(discard), PNG_A);

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  const replay = await restarted.setCurrent({ projectId: 'project-a', imageId: revisedId, operationId });
  assert.equal(replay.currentImageId, revisedId);
  if (process.platform === 'win32') {
    await assert.rejects(readFile(discard), { code: 'ENOENT' });
  } else {
    assert.deepEqual(await readFile(discard), PNG_A);
  }
  await assert.rejects(readFile(paths.currentPublication), { code: 'ENOENT' });
});

test('current cleanup preserves a recreated discard after the exact source transfer', async (t) => {
  let discard = null;
  let externalIdentity = null;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage, payload) => {
        if (stage !== 'after_current_cleanup_move_before_identity_journal'
          || payload.kind !== 'backup') return;
        discard = payload.discardPath;
        const replacement = `${discard}.external`;
        await writeFile(replacement, PNG_A);
        await unlink(discard);
        await rename(replacement, discard);
        externalIdentity = await lstat(discard, { bigint: true });
        const error = new Error('simulated crash after exact cleanup transfer and discard recreation');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const { revisedId } = await registerPrimaryRevision(fixture, {
    label: 'current-discard-recreated-after-transfer',
    original,
    bytes: PNG_B,
    createdAt: '2026-08-09T04:41:35.000Z'
  });
  const requestId = operationId('current-discard-recreated-after-transfer');
  const paths = galleryPaths(fixture.root);

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId: requestId
  }), /cleanup transfer and discard recreation/u);
  assert.ok(discard);
  assert.ok(externalIdentity);

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  const replay = await restarted.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId: requestId
  });

  assert.equal(replay.currentImageId, revisedId);
  const recovered = await restarted.list({ projectId: 'project-a', types: ['characters'] });
  assert.equal(recovered.assets[0].currentImageId, revisedId);
  const retained = await lstat(discard, { bigint: true });
  assert.equal(retained.dev, externalIdentity.dev);
  assert.equal(retained.ino, externalIdentity.ino);
  assert.deepEqual(await readFile(discard), PNG_A);
  await assert.rejects(readFile(paths.currentPublication), { code: 'ENOENT' });
});

test('current cleanup replay clears a moved phase after exact deletion beat its journal write', async (t) => {
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage, payload) => {
        if (stage !== 'after_current_cleanup_delete_before_journal'
          || payload.kind !== 'backup') return;
        const error = new Error('simulated crash after exact current cleanup deletion');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const { revisedId } = await registerPrimaryRevision(fixture, {
    label: 'current-cleanup-delete-before-journal',
    original
  });
  const requestId = operationId('current-cleanup-delete-before-journal');

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId: requestId
  }), /exact current cleanup deletion/u);
  const paths = galleryPaths(fixture.root);
  const journal = JSON.parse(await readFile(paths.currentPublication, 'utf8'));
  assert.equal(journal.cleanup.kind, 'backup');
  assert.equal(journal.cleanup.phase, 'moved');
  await assert.rejects(
    readFile(join(fixture.root, ...journal.cleanup.discardPath.split('/'))),
    { code: 'ENOENT' }
  );

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  const replay = await restarted.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId: requestId
  });
  assert.equal(replay.currentImageId, revisedId);
  await assert.rejects(readFile(paths.currentPublication), { code: 'ENOENT' });
});

test('current cleanup never acquires an owned file through a swapped output directory junction', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows junction semantics only');
    return;
  }
  const outside = await mkdtemp(join(tmpdir(), 'ka-current-cleanup-acquire-outside-'));
  let outputDirectory = null;
  let escapedDirectory = null;
  let swapped = false;
  let setupError = null;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage, payload) => {
        if (stage !== 'before_current_cleanup_move' || payload.kind !== 'backup' || swapped) return;
        escapedDirectory = join(outside, 'escaped-output');
        try {
          await rename(outputDirectory, escapedDirectory);
          await symlink(escapedDirectory, outputDirectory, 'junction');
        } catch (error) {
          setupError = error;
          throw error;
        }
        swapped = true;
      }
    }
  });
  t.after(() => Promise.all([
    rm(fixture.root, { recursive: true, force: true }),
    rm(outside, { recursive: true, force: true })
  ]));
  const output = join(fixture.root, ...fixture.characterPath.split('/'));
  outputDirectory = join(output, '..');
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const { revisedId } = await registerPrimaryRevision(fixture, {
    label: 'current-cleanup-acquire-junction-swap',
    original
  });

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId,
    operationId: operationId('current-cleanup-acquire-junction-swap')
  }), () => {
    assert.ifError(setupError);
    return true;
  });

  assert.equal(swapped, true);
  const escapedEntries = await readdir(escapedDirectory);
  assert.equal(escapedEntries.some((name) => name.endsWith('.discard')), false);
  assert.equal(escapedEntries.some((name) => name.endsWith('.gallery-current.previous')), true);
  assert.deepEqual(
    await readFile(join(escapedDirectory, fixture.characterPath.split('/').at(-1))),
    PNG_B
  );
});

test('current cleanup preserves a recreated public source after its exact discard move', async (t) => {
  let externalIdentity = null;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage, payload) => {
        if (stage === 'after_output_publish') {
          throw new Error('trigger current publication rollback');
        }
        if (stage !== 'after_current_cleanup_move_before_identity_journal'
          || payload.kind !== 'published') return;
        await writeFile(payload.sourcePath, PNG_B);
        externalIdentity = await lstat(payload.sourcePath, { bigint: true });
        const error = new Error('simulated crash after public source recreation');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const output = join(fixture.root, ...fixture.characterPath.split('/'));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('current-cleanup-recreated-public-source');
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, revisionPath.split('/'), PNG_B);
  const registration = await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1, imageId: revisedId, assetId: 'CHAR-001-EP1', assetName: '赵婉',
      assetType: 'characters', parentImageId: original, backend: 'builtin',
      status: 'pending_review', outputPath: revisionPath, usedPrompt: 'cleanup recreated source',
      promptSource: 'exact', revisionInstruction: 'preserve public writer after exact acquire',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T04:41:40.000Z'
    }
  });
  const requestId = operationId('current-cleanup-recreated-public-source');

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId: requestId
  }), /public source recreation/u);
  assert.ok(externalIdentity);
  const paths = galleryPaths(fixture.root);
  const journal = JSON.parse(await readFile(paths.currentPublication, 'utf8'));
  assert.equal(journal.cleanup.kind, 'published');
  assert.equal(journal.cleanup.phase, 'acquiring');
  const discard = join(fixture.root, ...journal.cleanup.discardPath.split('/'));
  assert.deepEqual(await readFile(discard), PNG_B);
  assert.deepEqual(await readFile(output), PNG_B);

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  const recovered = await restarted.list({ projectId: 'project-a', types: ['characters'] });
  assert.equal(recovered.assets[0].currentImageId, original);
  const retainedIdentity = await lstat(output, { bigint: true });
  assert.equal(retainedIdentity.dev, externalIdentity.dev);
  assert.equal(retainedIdentity.ino, externalIdentity.ino);
  assert.deepEqual(await readFile(output), PNG_B);
  const pointer = JSON.parse(await readFile(paths.current, 'utf8'));
  assert.equal(pointer.currentByGroup[registration.groupId], original);
  assert.equal(pointer.outputIdentityByGroup[registration.groupId], undefined);
  assert.equal(pointer.unownedOutputByGroup[registration.groupId], original);
  await assert.rejects(readFile(paths.currentPublication), { code: 'ENOENT' });
});

test('current cleanup preserves a same-bytes external replacement at its private delete path', async (t) => {
  let externalDiscardPath = null;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage, payload) => {
        if (stage !== 'before_current_cleanup_exact_delete' || payload.kind !== 'backup') return;
        externalDiscardPath = payload.discardPath;
        const replacement = `${externalDiscardPath}.external`;
        await writeFile(replacement, PNG_A);
        await unlink(externalDiscardPath);
        await rename(replacement, externalDiscardPath);
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('current-cleanup-external-delete-replacement');
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, revisionPath.split('/'), PNG_B);
  await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1, imageId: revisedId, assetId: 'CHAR-001-EP1', assetName: '赵婉',
      assetType: 'characters', parentImageId: original, backend: 'builtin',
      status: 'pending_review', outputPath: revisionPath, usedPrompt: 'cleanup replacement',
      promptSource: 'exact', revisionInstruction: 'preserve another writer at private deletion',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T04:37:00.000Z'
    }
  });

  const selected = await fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId,
    operationId: '8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f8f'
  });
  assert.equal(selected.currentImageId, revisedId);
  assert.ok(externalDiscardPath);
  assert.deepEqual(await readFile(externalDiscardPath), PNG_A);
  assert.deepEqual(
    await readFile(join(fixture.root, ...fixture.characterPath.split('/'))),
    PNG_B
  );
  await assert.rejects(readFile(galleryPaths(fixture.root).currentPublication), { code: 'ENOENT' });
});

test('current cleanup never deletes a private file through a swapped output directory junction', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows junction semantics only');
    return;
  }
  const outside = await mkdtemp(join(tmpdir(), 'ka-current-cleanup-delete-outside-'));
  let outputDirectory = null;
  let escapedDirectory = null;
  let discardPath = null;
  let swapped = false;
  let setupError = null;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage, payload) => {
        if (stage !== 'before_current_cleanup_exact_delete'
          || payload.kind !== 'backup' || swapped) return;
        discardPath = payload.discardPath;
        escapedDirectory = join(outside, 'escaped-output');
        try {
          await rename(outputDirectory, escapedDirectory);
          await symlink(escapedDirectory, outputDirectory, 'junction');
        } catch (error) {
          setupError = error;
          throw error;
        }
        swapped = true;
      }
    }
  });
  t.after(() => Promise.all([
    rm(fixture.root, { recursive: true, force: true }),
    rm(outside, { recursive: true, force: true })
  ]));
  const output = join(fixture.root, ...fixture.characterPath.split('/'));
  outputDirectory = join(output, '..');
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const { revisedId } = await registerPrimaryRevision(fixture, {
    label: 'current-cleanup-delete-junction-swap',
    original
  });

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId,
    operationId: operationId('current-cleanup-delete-junction-swap')
  }), () => {
    assert.ifError(setupError);
    return true;
  });

  assert.equal(swapped, true);
  assert.ok(discardPath);
  assert.deepEqual(await readFile(join(escapedDirectory, discardPath.split('\\').at(-1))), PNG_A);
  assert.deepEqual(
    await readFile(join(escapedDirectory, fixture.characterPath.split('/').at(-1))),
    PNG_B
  );
});

test('current journal removal converges when it disappears after the first identity capture',
  async (t) => {
    let removed = false;
    const fixture = await makeProject({
      dependencies: {
        currentVersionFault: async (stage, payload) => {
          if (stage !== 'after_current_publication_journal_identity_capture_before_read'
            || removed) return;
          removed = true;
          await unlink(payload.journalPath);
        }
      }
    });
    t.after(() => rm(fixture.root, { recursive: true, force: true }));
    const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
    const original = before.assets[0].currentImageId;
    const { revisedId } = await registerPrimaryRevision(fixture, {
      label: 'current-journal-missing-after-first-identity',
      original,
      bytes: PNG_B,
      createdAt: '2026-08-09T04:41:53.000Z'
    });
    const requestId = operationId('current-journal-missing-after-first-identity');

    const selected = await fixture.service.setCurrent({
      projectId: 'project-a', imageId: revisedId, operationId: requestId
    });

    assert.equal(removed, true);
    assert.equal(selected.currentImageId, revisedId);
    await assert.rejects(
      readFile(galleryPaths(fixture.root).currentPublication),
      { code: 'ENOENT' }
    );
    const restarted = createGalleryService({
      resolveProjectRoot: async () => ({ rootPath: fixture.root })
    });
    const recovered = await restarted.list({ projectId: 'project-a', types: ['characters'] });
    assert.equal(recovered.assets[0].currentImageId, revisedId);
    const replay = await restarted.setCurrent({
      projectId: 'project-a', imageId: revisedId, operationId: requestId
    });
    assert.deepEqual(replay, selected);
  });

test('current journal removal converges when it disappears after its stable read', async (t) => {
  let removed = false;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage, payload) => {
        if (stage !== 'after_current_publication_journal_read_before_identity_revalidation'
          || removed) return;
        removed = true;
        await unlink(payload.journalPath);
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const { revisedId } = await registerPrimaryRevision(fixture, {
    label: 'current-journal-missing-after-stable-read',
    original,
    bytes: PNG_B,
    createdAt: '2026-08-09T04:41:54.000Z'
  });
  const requestId = operationId('current-journal-missing-after-stable-read');

  const selected = await fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId: requestId
  });

  assert.equal(removed, true);
  assert.equal(selected.currentImageId, revisedId);
  await assert.rejects(
    readFile(galleryPaths(fixture.root).currentPublication),
    { code: 'ENOENT' }
  );
  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  const recovered = await restarted.list({ projectId: 'project-a', types: ['characters'] });
  assert.equal(recovered.assets[0].currentImageId, revisedId);
  const replay = await restarted.setCurrent({
    projectId: 'project-a', imageId: revisedId, operationId: requestId
  });
  assert.deepEqual(replay, selected);
});

test('current journal deletion preserves a same-bytes replacement after ownership validation', async (t) => {
  let replaced = false;
  let externalIdentity = null;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage, payload) => {
        if (stage !== 'before_current_publication_journal_exact_delete' || replaced) return;
        replaced = true;
        const bytes = await readFile(payload.journalPath);
        const replacement = `${payload.journalPath}.external`;
        await writeFile(replacement, bytes);
        await unlink(payload.journalPath);
        await rename(replacement, payload.journalPath);
        externalIdentity = await lstat(payload.journalPath, { bigint: true });
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const { revisedId } = await registerPrimaryRevision(fixture, {
    label: 'current-journal-external-replacement',
    original,
    bytes: PNG_B,
    createdAt: '2026-08-09T04:41:55.000Z'
  });

  await expectCode(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId,
    operationId: operationId('current-journal-external-replacement')
  }), 'GALLERY_CURRENT_RECOVERY_REQUIRED');

  assert.equal(replaced, true);
  assert.ok(externalIdentity);
  const journalPath = galleryPaths(fixture.root).currentPublication;
  const retained = await lstat(journalPath, { bigint: true });
  assert.equal(retained.dev, externalIdentity.dev);
  assert.equal(retained.ino, externalIdentity.ino);
});

test('current journal deletion converges when the validated journal is already absent', async (t) => {
  let removed = false;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage, payload) => {
        if (stage !== 'before_current_publication_journal_exact_delete' || removed) return;
        removed = true;
        await unlink(payload.journalPath);
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const { revisedId } = await registerPrimaryRevision(fixture, {
    label: 'current-journal-already-absent',
    original,
    bytes: PNG_B,
    createdAt: '2026-08-09T04:41:56.000Z'
  });

  const selected = await fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId,
    operationId: operationId('current-journal-already-absent')
  });

  assert.equal(removed, true);
  assert.equal(selected.currentImageId, revisedId);
  assert.deepEqual(
    await readFile(join(fixture.root, ...fixture.characterPath.split('/'))),
    PNG_B
  );
  await assert.rejects(readFile(galleryPaths(fixture.root).currentPublication), { code: 'ENOENT' });
});

test('current journal deletion never follows a swapped gallery-state junction', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows junction semantics only');
    return;
  }
  const outside = await mkdtemp(join(tmpdir(), 'ka-current-journal-delete-outside-'));
  let escapedDirectory = null;
  let swapped = false;
  let setupError = null;
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage, payload) => {
        if (stage !== 'before_current_publication_journal_exact_delete' || swapped) return;
        const galleryStateDirectory = dirname(payload.journalPath);
        escapedDirectory = join(outside, 'escaped-gallery-state');
        try {
          await rename(galleryStateDirectory, escapedDirectory);
          await symlink(escapedDirectory, galleryStateDirectory, 'junction');
        } catch (error) {
          setupError = error;
          throw error;
        }
        swapped = true;
      }
    }
  });
  t.after(() => Promise.all([
    rm(fixture.root, { recursive: true, force: true }),
    rm(outside, { recursive: true, force: true })
  ]));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const { revisedId } = await registerPrimaryRevision(fixture, {
    label: 'current-journal-directory-junction-swap',
    original,
    bytes: PNG_B,
    createdAt: '2026-08-09T04:41:58.000Z'
  });

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId,
    operationId: operationId('current-journal-directory-junction-swap')
  }), (error) => {
    assert.ifError(setupError);
    assert.ok(error instanceof GalleryServiceError, error?.stack ?? String(error));
    assert.equal(error.code, 'GALLERY_CURRENT_RECOVERY_REQUIRED');
    return true;
  });

  assert.equal(swapped, true);
  assert.ok(escapedDirectory);
  await lstat(join(escapedDirectory, 'current-publication.json'));
});

test('current recovery rejects an impossible journal before mutating publication files', async (t) => {
  const fixture = await makeProject({
    dependencies: {
      currentVersionFault: async (stage) => {
        if (stage !== 'after_output_publish') return;
        const error = new Error('simulated crash before current journal corruption');
        error.simulateProcessCrash = true;
        throw error;
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('current-invalid-publication-journal');
  const revisionPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, revisionPath.split('/'), PNG_B);
  await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1, imageId: revisedId, assetId: 'CHAR-001-EP1', assetName: '赵婉',
      assetType: 'characters', parentImageId: original, backend: 'builtin',
      status: 'pending_review', outputPath: revisionPath, usedPrompt: 'invalid current journal',
      promptSource: 'exact', revisionInstruction: 'reject impossible ownership state',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T04:42:00.000Z'
    }
  });

  await assert.rejects(fixture.service.setCurrent({
    projectId: 'project-a', imageId: revisedId,
    operationId: '9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b'
  }), /before current journal corruption/u);
  const paths = galleryPaths(fixture.root);
  const journal = JSON.parse(await readFile(paths.currentPublication, 'utf8'));
  const output = join(fixture.root, ...fixture.characterPath.split('/'));
  const backup = join(fixture.root, ...journal.backupPath.split('/'));
  journal.candidateIdentity = null;
  await writeFile(paths.currentPublication, `${JSON.stringify(journal)}\n`);

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root })
  });
  await expectCode(
    restarted.list({ projectId: 'project-a', types: ['characters'] }),
    'GALLERY_CURRENT_RECOVERY_REQUIRED'
  );
  assert.deepEqual(await readFile(output), PNG_B);
  assert.deepEqual(await readFile(backup), PNG_A);
});

test('current selection blocks an active ordinary claim before current or output mutation', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('current-selection-active-ordinary-claim');

  // Use the canonical output as the selected receipt's mirror so a successful
  // switch would replace it with PNG_B. The final precondition rebuild records
  // the deliberately restored PNG_A and the active queue in one fresh index.
  await writeFile(join(fixture.root, ...fixture.characterPath.split('/')), PNG_B);
  await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1,
      imageId: revisedId,
      assetKey: 'characters:CHAR-001-EP1',
      assetId: 'CHAR-001-EP1',
      assetName: '赵婉',
      assetType: 'characters',
      parentImageId: original,
      backend: 'builtin',
      status: 'pending_review',
      outputPath: fixture.characterPath,
      usedPrompt: 'active ordinary claim guard prompt',
      promptSource: 'exact',
      revisionInstruction: '切换主图前检查普通出图占用',
      inputFingerprint: 'active-claim-current-selection',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T04:00:00.000Z'
    }
  });
  await Promise.all([
    writeFile(join(fixture.root, ...fixture.characterPath.split('/')), PNG_A),
    writeJson(join(fixture.root, 'cache', '出图进度.json'), {
      version: 3,
      items: {
        '角色:CHAR-001-EP1': {
          status: 'generating',
          backend: 'builtin',
          outputPath: fixture.characterPath,
          inputFingerprint: 'character-input',
          updatedAt: '2026-08-09T03:59:00.000Z'
        },
        '场景:SCENE-002-EP2': {
          status: 'completed',
          backend: 'api',
          outputPath: fixture.scenePath,
          inputFingerprint: 'scene-input',
          updatedAt: '2026-08-01T02:00:00.000Z'
        }
      }
    })
  ]);
  await fixture.service.reconcile({ projectId: 'project-a' });
  const currentPath = join(fixture.root, '.ka', 'state', 'gallery', 'current.json');
  const currentBefore = await readFile(currentPath, 'utf8');
  const outputBefore = await readFile(join(fixture.root, ...fixture.characterPath.split('/')));

  await expectCode(
    fixture.service.setCurrent({
      projectId: 'project-a',
      imageId: revisedId,
      operationId: operationId('active-claim-blocked')
    }),
    'GALLERY_IMAGE_IN_USE'
  );

  assert.equal(await readFile(currentPath, 'utf8'), currentBefore);
  assert.deepEqual(
    await readFile(join(fixture.root, ...fixture.characterPath.split('/'))),
    outputBefore
  );
  const afterBlocked = await fixture.service.list({
    projectId: 'project-a', types: ['characters']
  });
  assert.equal(afterBlocked.assets[0].currentImageId, original);

  const scene = (await fixture.service.list({ projectId: 'project-a', types: ['scenes'] }))
    .assets[0];
  await expectCode(fixture.service.setCurrent({
    projectId: 'project-a',
    imageId: scene.currentImageId,
    operationId: operationId('current-is-not-history')
  }), 'GALLERY_VERSION_NOT_HISTORY');
});

test('current selection succeeds after durable commit when derived index refresh fails', async (t) => {
  let failAfterCurrentImageId = null;
  const fixture = await makeProject({
    dependencies: {
      buildAndStoreIndex: async (...args) => {
        if (failAfterCurrentImageId) {
          const current = JSON.parse(await readFile(args[1].current, 'utf8'));
          if (Object.values(current.currentByAsset).includes(failAfterCurrentImageId)) {
            failAfterCurrentImageId = null;
            throw new Error('injected derived index refresh failure');
          }
        }
        return buildAndStoreIndex(...args);
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));

  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const original = before.assets[0].currentImageId;
  const revisedId = imageId('post-commit-index-refresh-failure');
  const outputPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, outputPath.split('/'), PNG_B);
  await fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      version: 1,
      imageId: revisedId,
      assetId: 'CHAR-001-EP1',
      assetName: '赵婉',
      assetType: 'characters',
      parentImageId: original,
      backend: 'builtin',
      status: 'pending_review',
      outputPath,
      usedPrompt: 'post-commit index refresh prompt',
      promptSource: 'exact',
      revisionInstruction: 'post-commit index refresh revision',
      file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
      createdAt: '2026-08-09T03:30:00.000Z'
    }
  });

  failAfterCurrentImageId = revisedId;
  assert.deepEqual(
    await fixture.service.setCurrent({
      projectId: 'project-a',
      imageId: revisedId,
      operationId: operationId('derived-index-refresh')
    }),
    {
      version: 1,
      projectId: 'project-a',
      assetId: 'CHAR-001-EP1',
      imageId: revisedId,
      currentImageId: revisedId
    }
  );

  const currentPath = join(fixture.root, '.ka', 'state', 'gallery', 'current.json');
  const indexPath = join(fixture.root, '.ka', 'state', 'gallery', 'index.json');
  const committed = JSON.parse(await readFile(currentPath, 'utf8'));
  const staleIndex = JSON.parse(await readFile(indexPath, 'utf8'));
  assert.equal(committed.currentByAsset['characters:CHAR-001-EP1'], revisedId);
  assert.equal(staleIndex.currentByAsset['characters:CHAR-001-EP1'], original);

  const repaired = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  assert.equal(repaired.assets[0].currentImageId, revisedId);
  const repairedIndex = JSON.parse(await readFile(indexPath, 'utf8'));
  assert.equal(repairedIndex.currentByAsset['characters:CHAR-001-EP1'], revisedId);
});

test('immutable receipt conflicts are rejected and image paths never come from selectors', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({ projectId: 'project-a', types: ['characters'] });
  const revisedId = imageId('immutable-version');
  const outputPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, outputPath.split('/'), PNG_B);
  const baseReceipt = {
    version: 1, imageId: revisedId, assetId: 'CHAR-001-EP1', assetName: '赵婉',
    assetType: 'characters', parentImageId: before.assets[0].currentImageId,
    backend: 'builtin', status: 'pending_review', outputPath,
    usedPrompt: '精确提示词', promptSource: 'exact', revisionInstruction: '增加微笑',
    file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
    createdAt: '2026-08-09T04:00:00.000Z'
  };
  await fixture.service.registerReceipt({ projectId: 'project-a', receipt: baseReceipt });
  await expectCode(fixture.service.registerReceipt({
    projectId: 'project-a', receipt: { ...baseReceipt, usedPrompt: '被篡改的提示词' }
  }), 'GALLERY_RECEIPT_CONFLICT');
  await expectCode(
    fixture.service.readImage({ projectId: 'project-a', imageId: '../secret.png' }),
    'INVALID_GALLERY_IMAGE_ID'
  );
  await expectCode(fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: { ...baseReceipt, imageId: imageId('escape'), outputPath: '../secret.png' }
  }), 'GALLERY_PATH_UNSAFE');
});

test('a corrupt index is rebuilt without losing the durable current-version pointer', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const first = await fixture.service.list({ projectId: 'project-a' });
  const selected = first.assets.find((asset) => asset.assetId === 'SCENE-002-EP2').currentImageId;
  const indexPath = join(fixture.root, '.ka', 'state', 'gallery', 'index.json');
  await writeFile(indexPath, '{broken index', 'utf8');

  const rebuilt = await fixture.service.list({ projectId: 'project-a' });
  assert.equal(rebuilt.assets.length, 3);
  assert.equal(
    rebuilt.assets.find((asset) => asset.assetId === 'SCENE-002-EP2').currentImageId,
    selected
  );
  const stored = JSON.parse(await readFile(indexPath, 'utf8'));
  assert.equal(stored.version, INDEX_VERSION);
  assert.equal(stored.receipts.length, 3);
});

test('gallery scanning rejects output directories that are junctions or symbolic links', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-gallery-link-project-'));
  const outside = await mkdtemp(join(tmpdir(), 'ka-gallery-link-outside-'));
  t.after(() => Promise.all([
    rm(root, { recursive: true, force: true }),
    rm(outside, { recursive: true, force: true })
  ]));
  await mkdir(join(root, '输出', '资产图'), { recursive: true });
  await writeFile(join(outside, 'CHAR-999-EP1_窃取.png'), PNG_A);
  try {
    await symlink(outside, join(root, '输出', '资产图', '角色'),
      process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error?.code)) {
      t.skip(`symlinks unavailable: ${error.code}`);
      return;
    }
    throw error;
  }
  const service = createGalleryService({ resolveProjectRoot: async () => root });
  await expectCode(service.list({ projectId: 'project-a' }), 'GALLERY_PATH_UNSAFE');
});

test('in-flight canonical outputs are not imported before an exact receipt can be finalized', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-gallery-inflight-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const activePath = '输出/资产图/角色/CHAR-010-EP1_生成中.png';
  const legacyPath = '输出/资产图/道具/PROP-011-EP1_旧道具.png';
  await Promise.all([
    writePng(root, activePath.split('/'), PNG_A),
    writePng(root, legacyPath.split('/'), PNG_B),
    writeJson(join(root, 'cache', '出图队列.json'), {
      version: 4,
      items: [{
        key: '角色:CHAR-010-EP1', sheetName: '角色', assetId: 'CHAR-010-EP1',
        assetName: '生成中', prompt: '尚未终态的精确提示词', outputPath: activePath,
        inputFingerprint: 'active-input'
      }]
    }),
    writeJson(join(root, 'cache', '出图进度.json'), {
      version: 3,
      items: {
        '角色:CHAR-010-EP1': {
          status: 'generating', backend: 'builtin', outputPath: activePath,
          inputFingerprint: 'active-input', updatedAt: '2026-08-09T00:00:00.000Z'
        }
      }
    })
  ]);
  const service = createGalleryService({ resolveProjectRoot: async () => root });

  const gallery = await service.list({ projectId: 'project_' });
  assert.deepEqual(gallery.assets.map((asset) => asset.assetId), ['PROP-011-EP1']);
  const activeAssetKey = 'characters:CHAR-010-EP1';
  const activeId = `img-${createHash('sha256')
    .update(activeAssetKey).update('\0').update(sha256(PNG_A)).digest('hex')}`;
  await assert.rejects(
    readFile(join(root, '.ka', 'state', 'gallery', 'receipts', `${activeId}.json`)),
    (error) => error?.code === 'ENOENT'
  );
});

test('prompt availability and source metadata cannot contradict each other', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const original = (await fixture.service.list({ projectId: 'project-a' }))
    .assets.find((asset) => asset.assetId === 'CHAR-001-EP1').currentImageId;
  const revisedId = imageId('invalid-prompt-source');
  const outputPath = `输出/资产图/返修/characters/CHAR-001-EP1/${revisedId}.png`;
  await writePng(fixture.root, outputPath.split('/'), PNG_B);

  const baseReceipt = {
    version: 1,
    imageId: revisedId,
    assetId: 'CHAR-001-EP1',
    assetName: '赵婉',
    assetType: 'characters',
    parentImageId: original,
    backend: 'builtin',
    status: 'pending_review',
    outputPath,
    revisionInstruction: '测试',
    file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
    createdAt: '2026-08-09T05:00:00.000Z'
  };
  await expectCode(fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: {
      ...baseReceipt,
      usedPrompt: '不应与 unavailable 同时出现',
      promptSource: 'unavailable'
    }
  }), 'INVALID_GALLERY_RECEIPT');
  await expectCode(fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: { ...baseReceipt, usedPrompt: ' \n ', promptSource: 'unavailable' }
  }), 'INVALID_GALLERY_RECEIPT');
  await expectCode(fixture.service.registerReceipt({
    projectId: 'project-a',
    receipt: { ...baseReceipt, usedPrompt: ' \n ', promptSource: 'exact' }
  }), 'INVALID_GALLERY_RECEIPT');
});

test('paged list performs server-side search and reuses a fresh persisted file snapshot', async (t) => {
  let loadCount = 0;
  let scanCount = 0;
  const fixture = await makeProject({
    dependencies: {
      loadReceipts: async (...args) => {
        loadCount += 1;
        return loadReceipts(...args);
      },
      scanHistoricalImages: async (...args) => {
        scanCount += 1;
        return scanHistoricalImages(...args);
      }
    }
  });
  t.after(() => rm(fixture.root, { recursive: true, force: true }));

  const first = await fixture.service.list({
    projectId: 'project-a', limit: 1, offset: 0, refresh: true
  });
  assert.equal(first.version, 2);
  assert.deepEqual(first.page, { offset: 0, limit: 1, total: 3, nextOffset: 1 });
  assert.deepEqual({ loadCount, scanCount }, { loadCount: 1, scanCount: 1 });

  const restarted = createGalleryService({
    resolveProjectRoot: async () => ({ rootPath: fixture.root }),
    dependencies: {
      loadReceipts: async (...args) => {
        loadCount += 1;
        return loadReceipts(...args);
      },
      scanHistoricalImages: async (...args) => {
        scanCount += 1;
        return scanHistoricalImages(...args);
      }
    }
  });
  const refreshed = await restarted.list({
    projectId: 'project-a', limit: 1, offset: 0, refresh: false
  });
  assert.equal(refreshed.assets[0].assetId, first.assets[0].assetId);
  assert.deepEqual({ loadCount, scanCount }, { loadCount: 1, scanCount: 1 });

  const second = await restarted.list({
    projectId: 'project-a',
    limit: 1,
    offset: first.page.nextOffset,
    expectedGeneration: first.generation
  });
  assert.equal(second.page.offset, 1);
  assert.equal(second.assets.length, 1);
  const searched = await restarted.list({
    projectId: 'project-a',
    types: ['scenes'],
    query: '雨夜',
    limit: 10,
    offset: 0
  });
  assert.deepEqual(searched.assets.map((asset) => asset.assetId), ['SCENE-002-EP2']);
  await expectCode(restarted.list({
    projectId: 'project-a', limit: 10, offset: 4
  }), 'INVALID_GALLERY_PAGE');
});

test('explicit paged refresh discovers an externally finalized immutable receipt', async (t) => {
  const fixture = await makeProject();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await fixture.service.list({
    projectId: 'project-a', limit: 10, offset: 0, refresh: true
  });
  assert.equal(before.page.total, 3);

  const externalId = imageId('external-finalized-receipt');
  const sourcePath = `输出/资产图/返修/characters/CHAR-777-EP1/${externalId}.png`;
  await writePng(fixture.root, sourcePath.split('/'), PNG_B);
  await writeJson(join(
    fixture.root, '.ka', 'state', 'gallery', 'receipts', `${externalId}.json`
  ), {
    version: 1,
    imageId: externalId,
    assetId: 'CHAR-777-EP1',
    assetName: '外部完成资产',
    assetType: 'characters',
    parentImageId: null,
    backend: 'builtin',
    status: 'current',
    outputPath: sourcePath,
    usedPrompt: '只存在于不可变回执的外部提示词',
    promptSource: 'exact',
    revisionInstruction: 'SECRET-EXTERNAL-REVISION-INSTRUCTION',
    file: { sha256: sha256(PNG_B), size: PNG_B.length, width: 1, height: 1 },
    createdAt: '2026-08-10T00:00:00.000Z'
  });

  const cached = await fixture.service.list({
    projectId: 'project-a',
    query: '外部完成',
    types: ['characters'],
    limit: 10,
    offset: 0,
    refresh: false
  });
  assert.equal(cached.page.total, 0);

  const after = await fixture.service.list({
    projectId: 'project-a',
    query: '外部完成',
    types: ['characters'],
    limit: 10,
    offset: 0,
    refresh: true
  });
  assert.equal(after.page.total, 1);
  assert.equal(after.assets[0].currentImageId, externalId);
  const detail = await fixture.service.getImage({ projectId: 'project-a', imageId: externalId });
  assert.equal(detail.prompt, '只存在于不可变回执的外部提示词');
  assert.equal(detail.revisionInstruction, 'SECRET-EXTERNAL-REVISION-INSTRUCTION');
  const indexText = await readFile(join(fixture.root, '.ka', 'state', 'gallery', 'index.json'), 'utf8');
  assert.equal(indexText.includes(detail.prompt), false);
  assert.equal(indexText.includes(detail.revisionInstruction), false);
});

test('one asset with 1000 versions stays response-bounded and generation-protects later pages', async () => {
  const assetId = 'CHAR-900-EP1';
  const assetKey = `characters:${assetId}`;
  const receipts = Array.from({ length: 1000 }, (_, index) => ({
    version: 2,
    kind: 'gallery-image-metadata',
    imageId: imageId(`stress-version-${index}`),
    assetKey,
    assetId,
    assetName: '海量版本资产',
    assetType: 'characters',
    parentImageId: index ? imageId(`stress-version-${index - 1}`) : null,
    backend: 'builtin',
    promptSource: 'unavailable',
    promptAvailable: false,
    revisionInstruction: `SECRET-LARGE-INSTRUCTION-${index}-${'x'.repeat(20_000)}`,
    storedStatus: index ? 'pending' : 'current',
    inputFingerprint: '',
    blobPath: `.ka/state/gallery/blobs/${sha256(PNG_A).slice(0, 2)}/${sha256(PNG_A)}.png`,
    source: {
      path: `输出/资产图/返修/characters/${assetId}/${index}.png`,
      size: PNG_A.length,
      sha256: sha256(PNG_A),
      width: 1,
      height: 1
    },
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    integrityStatus: 'available',
    lineageStatus: index ? 'ok' : 'root'
  }));
  const currentImageId = receipts[0].imageId;
  const index = {
    receipts,
    currentByAsset: { [assetKey]: currentImageId },
    approvedImageIds: []
  };
  const list = await buildGalleryList({
    projectId: 'project-a',
    index,
    page: { limit: 1, offset: 0 },
    loadReceipt: async () => { throw new Error('unavailable prompts must not load receipts'); }
  });
  assert.equal(list.assets[0].versionCount, 1000);
  assert.equal(list.assets[0].versions.length, 8);
  assert.equal(list.assets[0].versions.some((version) => version.imageId === currentImageId), true);
  assert.equal(JSON.stringify(list).includes('SECRET-LARGE-INSTRUCTION'), false);
  assert.ok(Buffer.byteLength(JSON.stringify(list), 'utf8') < 50_000);
  const emptyLaterAssetPage = await buildGalleryList({
    projectId: 'project-a',
    index,
    page: { limit: 1, offset: 1 },
    expectedGeneration: list.generation,
    loadReceipt: async () => { throw new Error('empty page must not read receipts'); }
  });
  assert.equal(emptyLaterAssetPage.assets.length, 0);
  assert.equal(emptyLaterAssetPage.page.offset, 1);

  const first = buildGalleryVersionPage({
    projectId: 'project-a', index, assetId, page: { limit: 100, offset: 0 }
  });
  assert.equal(first.versions.length, 100);
  assert.equal(first.asset.versionCount, 1000);
  assert.equal(first.asset.versionGeneration, first.generation);
  assert.equal(first.asset.currentImageId, currentImageId);
  assert.equal(first.page.nextOffset, 100);
  const second = buildGalleryVersionPage({
    projectId: 'project-a',
    index,
    assetId,
    page: { limit: 100, offset: first.page.nextOffset },
    expectedGeneration: first.generation
  });
  assert.equal(second.versions.length, 100);
  assert.equal(new Set([...first.versions, ...second.versions].map((item) => item.imageId)).size, 200);

  const changedIndex = { ...index, receipts: [...receipts, {
    ...receipts.at(-1),
    imageId: imageId('stress-version-inserted'),
    createdAt: '2026-08-10T00:00:00.000Z'
  }] };
  assert.throws(
    () => buildGalleryVersionPage({
      projectId: 'project-a',
      index: changedIndex,
      assetId,
      page: { limit: 100, offset: 100 },
      expectedGeneration: first.generation
    }),
    (error) => error instanceof GalleryServiceError
      && error.code === 'GALLERY_VERSION_PAGE_CHANGED'
      && error.status === 409
  );
  const currentChangedIndex = {
    ...index,
    currentByAsset: { [assetKey]: receipts[999].imageId }
  };
  assert.throws(
    () => buildGalleryVersionPage({
      projectId: 'project-a',
      index: currentChangedIndex,
      assetId,
      page: { limit: 100, offset: 0 },
      expectedGeneration: first.generation
    }),
    (error) => error instanceof GalleryServiceError
      && error.code === 'GALLERY_VERSION_PAGE_CHANGED'
      && error.status === 409
  );
  const rebound = buildGalleryVersionPage({
    projectId: 'project-a',
    index: currentChangedIndex,
    assetId,
    page: { limit: 100, offset: 0 }
  });
  assert.equal(rebound.asset.currentImageId, receipts[999].imageId);
  assert.equal(rebound.asset.versions[0].imageId, receipts[999].imageId);
  await assert.rejects(
    buildGalleryList({
      projectId: 'project-a',
      index: changedIndex,
      page: { limit: 1, offset: 1 },
      expectedGeneration: list.generation,
      loadReceipt: async () => { throw new Error('changed page must fail before receipt reads'); }
    }),
    (error) => error instanceof GalleryServiceError
      && error.code === 'GALLERY_PAGE_CHANGED'
      && error.status === 409
  );
});

test('thumbnail generation rejects completion after the project root identity changes', async (t) => {
  const fixture = await makeProject();
  const replacementRoot = await mkdtemp(join(tmpdir(), 'ka-gallery-thumbnail-root-change-'));
  t.after(() => Promise.all([
    rm(fixture.root, { recursive: true, force: true }),
    rm(replacementRoot, { recursive: true, force: true })
  ]));
  let activeRoot = fixture.root;
  const service = createGalleryService({
    resolveProjectRoot: async () => activeRoot,
    dependencies: {
      generateThumbnail: async () => {
        activeRoot = replacementRoot;
        return PNG_A;
      }
    }
  });
  const listed = await service.list({ projectId: 'project-a' });
  const selected = listed.assets.find((asset) => (
    asset.versions.some((version) => version.width === 1 && version.height === 1)
  )).currentImageId;
  await expectCode(
    service.readThumbnail({ projectId: 'project-a', imageId: selected }),
    'PROJECT_ROOT_CHANGED'
  );
});

test('preview generation rejects completion after the project root identity changes', async (t) => {
  const fixture = await makeProject();
  const replacementRoot = await mkdtemp(join(tmpdir(), 'ka-gallery-preview-root-change-'));
  t.after(() => Promise.all([
    rm(fixture.root, { recursive: true, force: true }),
    rm(replacementRoot, { recursive: true, force: true })
  ]));
  let activeRoot = fixture.root;
  const preview = await generatePreviewWithPillow(PNG_A);
  const service = createGalleryService({
    resolveProjectRoot: async () => activeRoot,
    dependencies: {
      generatePreview: async () => {
        activeRoot = replacementRoot;
        return preview;
      }
    }
  });
  const listed = await service.list({ projectId: 'project-a' });
  const selected = listed.assets.find((asset) => (
    asset.versions.some((version) => version.width === 1 && version.height === 1)
  )).currentImageId;
  await expectCode(
    service.readPreview({ projectId: 'project-a', imageId: selected }),
    'PROJECT_ROOT_CHANGED'
  );
});
