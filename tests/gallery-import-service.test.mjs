import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import {
  normalizeExternalRegistrationToFormalAssets
} from '../engine/scripts/lib/formal-assets-contract.mjs';
import { createGalleryImportService } from '../src/server/gallery-import-service.mjs';
import { ImageInputNormalizerError } from '../src/server/image-input-normalizer.mjs';
import { IdentitySealStore } from '../src/server/screenplay-pipeline/identity-seal-store.mjs';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const IMPORT_ID = 'a'.repeat(32);
const normalizedPng = (sourceName = 'image.png') => ({
  sourceName,
  bytes: PNG,
  size: PNG.length,
  sha256: 'unused-by-gallery-import',
  width: 1,
  height: 1
});

const writeJson = async (target, value) => {
  await mkdir(join(target, '..'), { recursive: true });
  await writeFile(target, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
};

const registration = (characterCount = 1) => ({
  version: 1,
  source: 'external-workbook',
  filename: '资产表.xlsx',
  sha256: 'f'.repeat(64),
  registeredAt: '2026-08-25T00:00:00.000Z',
  assetCount: characterCount + 4,
  assets: {
    '角色': Array.from({ length: characterCount }, (_, index) => ({
      assetId: `CHR-${String(index + 1).padStart(3, '0')}-S07`,
      assetName: index === 0 ? '刘备（朝服）' : `角色 ${String(index + 1).padStart(3, '0')}`,
      productionNotes: '制作说明',
      rowNumber: index + 3
    })),
    '生物': [{
      assetId: 'CRE-001-S07', assetName: '赤兔马', productionNotes: '制作说明', rowNumber: 3
    }],
    '群演': [{
      assetId: 'EXT-001-S07', assetName: '宫廷侍卫', productionNotes: '制作说明', rowNumber: 3
    }],
    '场景': [{
      assetId: 'ENV-001-S07', assetName: '大殿', productionNotes: '制作说明', rowNumber: 3
    }],
    '道具': [{
      assetId: 'PRP-001-S07', assetName: '玉玺', productionNotes: '制作说明', rowNumber: 3
    }]
  }
});

const sealApprovedAssets = async (root) => {
  await mkdir(join(root, 'cache', 'screenplay', '.runtime', 'transactions'), { recursive: true });
  return new IdentitySealStore(root).seal({
    sourceDraft: {
      revisionId: '00000000-0000-4000-8000-000000000001',
      draftHash: 'a'.repeat(64)
    },
    sourceDirectory: {
      sourceFingerprint: 'b'.repeat(64),
      directoryHash: 'd'.repeat(64)
    },
    operationId: 'gallery-approved-assets',
    planHash: 'c'.repeat(64),
    allocatePublication: () => ({ assets: [{
      draftAssetId: 'draft-1',
      candidateIds: ['candidate-1'],
      assetId: 'CHAR-001-EP1',
      category: 'characters',
      assetName: '林默',
      scriptSetting: '',
      appearanceCount: 1,
      sourceOrder: 1
    }], occurrenceFacts: [{
      assetId: 'CHAR-001-EP1', episodeIndex: 1, sceneIndex: 1, text: '林默走进客厅。'
    }] })
  });
};

const fixture = async (context, { withFormalAssets = false, galleryAssets = [] } = {}) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-gallery-import-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'cache', 'screenplay'), { recursive: true });
  if (withFormalAssets) {
    await writeJson(
      join(root, 'cache', 'screenplay', '正式资产.json'),
      normalizeExternalRegistrationToFormalAssets(registration())
    );
  }
  const calls = [];
  const admissions = [];
  const galleryService = {
    list: async () => ({ version: 1, projectId: 'project-a', assets: galleryAssets }),
    importExternalImage: async (input) => {
      calls.push(['import', input]);
      return {
        version: 1,
        projectId: 'project-a',
        imageId: `img-${'1'.repeat(64)}`,
        assetId: `external-${input.importId}`,
        assetType: input.target?.assetType ?? 'external',
        currentImageId: `img-${'1'.repeat(64)}`,
        importId: input.importId,
        sourceName: input.sourceName,
        binding: input.target ? { status: 'bound' } : null
      };
    },
    bindExternalAsset: async (input) => { calls.push(['bind', input]); return { version: 1 }; },
    unbindExternalAsset: async (input) => { calls.push(['unbind', input]); return { version: 1 }; }
  };
  const service = createGalleryImportService({
    resolveProjectRoot: async () => root,
    materializeProjectRuntime: async () => ({}),
    galleryService,
    imageInputNormalizer: { normalize: async ({ sourceName }) => normalizedPng(sourceName) },
    withGalleryMutationAdmission: async (projectId, operation) => {
      admissions.push(projectId);
      return operation();
    }
  });
  return { root, service, calls, admissions };
};

test('gallery import delegates the whole upload transaction to the shared image input normalizer', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-gallery-import-runner-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'cache', 'screenplay'), { recursive: true });
  const invocations = [];
  const service = createGalleryImportService({
    resolveProjectRoot: async () => root,
    materializeProjectRuntime: async () => assert.fail('injected normalizer owns runtime materialization'),
    galleryService: {
      list: async () => ({ version: 1, projectId: 'project-a', assets: [] }),
      importExternalImage: async () => ({ version: 1 }),
      bindExternalAsset: async () => ({ version: 1 }),
      unbindExternalAsset: async () => ({ version: 1 })
    },
    imageInputNormalizer: {
      normalize: async (input) => {
        invocations.push(input);
        return normalizedPng(input.sourceName);
      }
    }
  });

  await service.importImage({
    projectId: 'project-a', filename: 'external.png', importId: IMPORT_ID,
    mode: 'external', stream: Readable.from([PNG])
  });
  assert.equal(invocations.length, 1);
  assert.equal(invocations[0].projectId, 'project-a');
  assert.equal(invocations[0].sourceName, 'external.png');
  assert.equal(typeof invocations[0].stream[Symbol.asyncIterator], 'function');
});

test('gallery import removes staging files after a normalization timeout', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-gallery-import-timeout-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'cache', 'screenplay'), { recursive: true });
  const service = createGalleryImportService({
    resolveProjectRoot: async () => root,
    materializeProjectRuntime: async () => assert.fail('injected normalizer owns runtime materialization'),
    galleryService: {
      list: async () => ({ version: 1, projectId: 'project-a', assets: [] }),
      importExternalImage: async () => assert.fail('timed-out normalization must not publish'),
      bindExternalAsset: async () => ({}),
      unbindExternalAsset: async () => ({})
    },
    imageInputNormalizer: {
      normalize: async () => { throw new ImageInputNormalizerError('timeout', 'timeout'); }
    }
  });

  await assert.rejects(service.importImage({
    projectId: 'project-a', filename: 'external.png', importId: IMPORT_ID,
    mode: 'external', stream: Readable.from([PNG])
  }), (error) => error.code === 'GALLERY_IMPORT_TOOL_TIMEOUT');
  await assert.rejects(readdir(join(root, '.ka', 'state', 'gallery', 'import-staging')), { code: 'ENOENT' });
});

test('a project without an asset table imports an isolated external asset through one short mutation admission', async (context) => {
  const { service, calls, admissions } = await fixture(context);
  const targets = await service.listImportTargets({ projectId: 'project-a' });
  assert.equal(targets.catalogStatus, 'none');
  assert.deepEqual(targets.importPolicy, {
    galleryEmpty: true, allowExternal: true, allowBound: false, defaultMode: 'external'
  });

  const imported = await service.importImage({
    projectId: 'project-a',
    filename: '外部角色.png',
    importId: IMPORT_ID,
    mode: 'external',
    stream: Readable.from([PNG])
  });
  assert.equal(imported.importId, IMPORT_ID);
  assert.deepEqual(admissions, ['project-a']);
  assert.equal(calls[0][0], 'import');
  assert.equal(calls[0][1].target, null);
  assert.match(calls[0][1].normalizedSourcePath, /import-staging\/normalized-/u);
});

test('an empty gallery binds against the one current formal asset document', async (context) => {
  const { service, calls } = await fixture(context, { withFormalAssets: true });
  const targets = await service.listImportTargets({ projectId: 'project-a', query: '刘备' });
  assert.equal(targets.catalogStatus, 'available');
  assert.equal(targets.catalogSource, 'current-formal-assets');
  assert.equal(targets.targets.length, 1);
  assert.deepEqual(targets.importPolicy, {
    galleryEmpty: true, allowExternal: true, allowBound: true, defaultMode: 'external'
  });
  await service.importImage({
    projectId: 'project-a', filename: 'external.png', importId: IMPORT_ID,
    mode: 'external', stream: Readable.from([PNG])
  });
  assert.equal(calls[0][1].target, null);
  await service.importImage({
    projectId: 'project-a', filename: 'bound.png', importId: 'b'.repeat(32),
    mode: 'bound', targetAssetType: 'characters', targetAssetId: 'CHR-001-S07',
    stream: Readable.from([PNG])
  });
  assert.deepEqual(calls[1][1].target, {
    assetKey: 'characters:CHR-001-S07',
    assetType: 'characters',
    assetId: 'CHR-001-S07',
    assetName: '刘备（朝服）'
  });

  const expectedTypes = ['characters', 'creatures', 'extras', 'scenes', 'props'];
  for (const assetType of expectedTypes) {
    const page = await service.listImportTargets({ projectId: 'project-a', assetType });
    assert.deepEqual(page.targets.map((target) => target.assetType), [assetType]);
  }
});

test('formal import targets bind later pages to the exact formal source fingerprint', async (context) => {
  const galleryAssets = [{
    assetType: 'characters',
    assetId: 'CHR-001-S07',
    currentImageId: `img-${'1'.repeat(64)}`
  }];
  const { root, service } = await fixture(context, { withFormalAssets: true, galleryAssets });
  await writeJson(
    join(root, 'cache', 'screenplay', '正式资产.json'),
    normalizeExternalRegistrationToFormalAssets(registration(101))
  );
  const first = await service.listImportTargets({
    projectId: 'project-a', limit: 100, offset: 0
  });
  assert.equal(first.version, 2);
  assert.match(first.sourceFingerprint, /^[a-f0-9]{64}$/u);
  assert.match(first.generation, /^[a-f0-9]{64}$/u);
  assert.equal(first.page.total, 105);
  assert.equal(first.page.nextOffset, 100);

  const second = await service.listImportTargets({
    projectId: 'project-a', limit: 100, offset: 100,
    expectedGeneration: first.generation
  });
  assert.equal(second.targets.length, 5);
  assert.equal(second.generation, first.generation);
  await assert.rejects(service.listImportTargets({
    projectId: 'project-a', limit: 100, offset: 100
  }), { code: 'INVALID_GALLERY_IMPORT_TARGET_QUERY' });

  galleryAssets[0] = {
    ...galleryAssets[0],
    currentImageId: `img-${'2'.repeat(64)}`
  };
  await assert.rejects(service.listImportTargets({
    projectId: 'project-a', limit: 100, offset: 100,
    expectedGeneration: first.generation
  }), { code: 'GALLERY_IMPORT_TARGETS_CHANGED' });
  const afterCurrentChange = await service.listImportTargets({
    projectId: 'project-a', limit: 100, offset: 0
  });
  assert.equal(afterCurrentChange.sourceFingerprint, first.sourceFingerprint);
  assert.notEqual(afterCurrentChange.generation, first.generation);

  await writeJson(
    join(root, 'cache', 'screenplay', '正式资产.json'),
    normalizeExternalRegistrationToFormalAssets(registration(102))
  );
  await assert.rejects(service.listImportTargets({
    projectId: 'project-a', limit: 100, offset: 100,
    expectedGeneration: afterCurrentChange.generation
  }), { code: 'GALLERY_IMPORT_TARGETS_CHANGED' });
});

test('an internal screenplay cannot expose a leftover external formal catalog before review is approved', async (context) => {
  const { root, service } = await fixture(context, { withFormalAssets: true });
  await writeJson(join(root, 'cache', '.layout.json'), {
    version: 4,
    owner: 'ka-project-storage'
  });
  await writeJson(join(root, 'cache', 'screenplay', '元数据', '阅读进度.json'), {
    owner: 'screenplay-pipeline',
    phase: 'ready',
    episodes: [{ episodeIndex: 1 }]
  });

  const targets = await service.listImportTargets({ projectId: 'project-a' });

  assert.equal(targets.catalogStatus, 'none');
  assert.equal(targets.catalogSource, null);
  assert.match(targets.message, /人工审核尚未完成/u);
  assert.equal(targets.targets.length, 0);
});

test('an approved queue is not exposed to the gallery before production notes publish current formal JSON', async (context) => {
  const { root, service } = await fixture(context, { withFormalAssets: true });
  await writeJson(join(root, 'cache', '.layout.json'), {
    version: 4,
    owner: 'ka-project-storage'
  });
  await writeJson(join(root, 'cache', 'screenplay', '元数据', '阅读进度.json'), {
    owner: 'screenplay-pipeline',
    phase: 'frozen',
    episodes: [{ episodeIndex: 1 }]
  });
  await sealApprovedAssets(root);

  const targets = await service.listImportTargets({ projectId: 'project-a' });

  assert.equal(targets.catalogStatus, 'none');
  assert.equal(targets.catalogSource, null);
  assert.match(targets.message, /制作说明尚未完成/u);
  assert.equal(targets.targets.length, 0);
});

test('an invalid current formal asset file returns a fixed redacted catalog error', async (context) => {
  const { root, service } = await fixture(context);
  await writeJson(join(root, 'cache', 'screenplay', '正式资产.json'), {
    secretPath: 'C:\\private\\operator\\asset-table.xlsx'
  });

  const targets = await service.listImportTargets({ projectId: 'project-a' });

  assert.equal(targets.catalogStatus, 'invalid');
  assert.equal(targets.message, '项目当前正式资产无法读取或无效');
  assert.equal(JSON.stringify(targets).includes('private'), false);
});

test('a partially populated gallery allows both import modes and forwards binding changes', async (context) => {
  const { service, calls, admissions } = await fixture(context, {
    withFormalAssets: true,
    galleryAssets: [{ assetType: 'characters', assetId: 'CHR-099-S07' }]
  });
  const targets = await service.listImportTargets({ projectId: 'project-a' });
  assert.deepEqual(targets.importPolicy, {
    galleryEmpty: false, allowExternal: true, allowBound: true, defaultMode: 'external'
  });
  await service.bindExternalAsset({
    projectId: 'project-a', externalAssetId: `external-${IMPORT_ID}`,
    targetAssetType: 'characters', targetAssetId: 'CHR-001-S07'
  });
  await service.unbindExternalAsset({
    projectId: 'project-a', externalAssetId: `external-${IMPORT_ID}`
  });
  assert.deepEqual(calls.map(([kind]) => kind), ['bind', 'unbind']);
  assert.deepEqual(admissions, ['project-a', 'project-a']);
});
