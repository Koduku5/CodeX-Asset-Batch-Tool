import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  assetTableQueueSourceFromDocument,
  assetTableQueueSourceFromQueue,
  externalAssetRegistrationBinding,
  readCurrentFormalAssetRecords,
  readOrderedAssetRecords
} from '../engine/scripts/lib/image_queue_asset_source.mjs';
import { CURRENT_FORMAL_ASSETS_VERSION, createCurrentFormalAssetsDocument } from '../engine/scripts/lib/formal-assets-contract.mjs';

const sheets = ['角色', '生物', '群演', '场景', '道具'];
const registration = {
  version: 1,
  source: 'external-workbook',
  filename: '资产表.xlsx',
  sha256: 'a'.repeat(64),
  registeredAt: '2026-08-21T01:02:03.000Z',
  assetCount: 1,
  assets: {
    '角色': [{ assetId: 'CHAR-001-EP1', assetName: '林舟', productionNotes: '设定', rowNumber: 2 }],
    '生物': [], '群演': [], '场景': [], '道具': []
  }
};

const writeFormalAssets = (root, assets) => writeFile(
  path.join(root, '正式资产.json'),
  `${JSON.stringify(createCurrentFormalAssetsDocument(assets), null, 2)}\n`,
  'utf8'
);

test('image queue source rejects invalid current formal asset fields', async (context) => {
  const cache = await mkdtemp(path.join(os.tmpdir(), 'ka-image-queue-source-'));
  context.after(() => rm(cache, { recursive: true, force: true }));
  await writeFile(path.join(cache, '正式资产.json'), JSON.stringify({
    version: CURRENT_FORMAL_ASSETS_VERSION,
    kind: 'formal-assets-current',
    assets: [{
      assetId: 'CHAR-001', category: 'characters', assetName: '林舟', scriptSetting: '',
      appearanceCount: 0, sourceOrder: 1
    }]
  }), 'utf8');

  await assert.rejects(
    readOrderedAssetRecords(cache, ['角色']),
    /appearanceCount/u
  );
});

test('image queue source reads only the ordered current formal asset file', async (context) => {
  const cache = await mkdtemp(path.join(os.tmpdir(), 'ka-image-queue-source-'));
  context.after(() => rm(cache, { recursive: true, force: true }));
  await mkdir(path.join(cache, '累计记录'), { recursive: true });
  await writeFile(path.join(cache, '累计记录', '角色记录.json'), JSON.stringify([
    { assetId: 'CHAR-999-EP1', firstRequiredEpisode: 1, firstRequiredOrder: 1 }
  ]), 'utf8');
  await writeFormalAssets(cache, [
    {
      assetId: 'CHAR-001', category: 'characters', assetName: '林舟', scriptSetting: '',
      appearanceCount: 2, sourceOrder: 1, productionNotes: '黑发青年，深灰常服。'
    },
    {
      assetId: 'PROP-001', category: 'props', assetName: '铜钥匙', scriptSetting: '旧铜钥匙。',
      appearanceCount: 1, sourceOrder: 2, productionNotes: '旧铜钥匙，齿纹清楚。'
    }
  ]);

  const records = await readOrderedAssetRecords(cache, sheets);
  assert.deepEqual(records.get('角色').map((record) => record.assetId), [
    'CHAR-001'
  ]);
  assert.deepEqual(records.get('道具').map((record) => record.assetId), ['PROP-001']);
});

test('image queue source rejects a resumable formal draft until every production note exists', async (context) => {
  const cache = await mkdtemp(path.join(os.tmpdir(), 'ka-image-queue-source-draft-'));
  context.after(() => rm(cache, { recursive: true, force: true }));
  await writeFormalAssets(cache, [{
    assetId: 'CHAR-001', category: 'characters', assetName: '林舟', scriptSetting: '',
    appearanceCount: 2, sourceOrder: 1
  }]);

  await assert.rejects(
    readOrderedAssetRecords(cache, sheets),
    /制作说明尚未全部完成/u
  );
});

test('image queue keeps only a compact external source binding', () => {
  assert.deepEqual(externalAssetRegistrationBinding(registration), {
    version: 1,
    source: 'external-workbook',
    filename: '资产表.xlsx',
    sha256: 'a'.repeat(64),
    registeredAt: '2026-08-21T01:02:03.000Z',
    assetCount: 1
  });
});

test('current formal source carries only the current external registration epoch', async (context) => {
  const cache = await mkdtemp(path.join(os.tmpdir(), 'ka-image-queue-external-source-'));
  context.after(() => rm(cache, { recursive: true, force: true }));
  await writeFormalAssets(cache, [{
    assetId: 'CHAR-001', category: 'characters', assetName: '林舟', scriptSetting: '',
    appearanceCount: 1, sourceOrder: 1, productionNotes: '黑发青年。'
  }]);
  const binding = externalAssetRegistrationBinding(registration);
  await writeFile(
    path.join(cache, '外部资产注册.json'),
    `${JSON.stringify(binding, null, 2)}\n`,
    'utf8'
  );

  const source = await readCurrentFormalAssetRecords(cache, sheets);

  assert.deepEqual(source.assetRegistration, binding);
  assert.deepEqual(source.recordsBySheet.get('角色').map(({ assetId }) => assetId), ['CHAR-001']);
});

test('selected asset workbook source is compacted into the queue and restored only from queue JSON', () => {
  const document = createCurrentFormalAssetsDocument([{
    assetId: 'CHAR-001-EP1', category: 'characters', assetName: '林舟',
    scriptSetting: '青年侦探', appearanceCount: 2, sourceOrder: 1,
    productionNotes: '雨夜，半身像，冷色侧光'
  }]);
  const binding = {
    version: 1, source: 'selected-asset-workbook', filename: '本次出图资产.xlsx',
    sha256: 'c'.repeat(64), importedAt: '2026-09-01T03:04:05.000Z', assetCount: 1
  };
  const selected = assetTableQueueSourceFromDocument({ version: 1, binding, document }, sheets);
  assert.equal(selected.eligibilityFingerprint, `asset-table:${'c'.repeat(64)}`);
  assert.deepEqual(selected.assetTableSource, binding);

  const restored = assetTableQueueSourceFromQueue({
    eligibilityFingerprint: selected.eligibilityFingerprint,
    assetTableSource: binding,
    items: [{
      key: '角色:CHAR-001-EP1', sheetName: '角色', rowNumber: 2,
      assetId: 'CHAR-001-EP1', assetName: '林舟', productionNotes: '雨夜，半身像，冷色侧光'
    }]
  }, sheets);
  assert.deepEqual(restored.recordsBySheet.get('角色'), [{
    assetId: 'CHAR-001-EP1', assetName: '林舟', productionNotes: '雨夜，半身像，冷色侧光', rowNumber: 2
  }]);
});
