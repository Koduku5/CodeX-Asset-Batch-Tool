import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  externalAssetRegistrationBinding,
  readExternalAssetRegistration,
  readOrderedAssetRecords
} from '../engine/scripts/lib/image_queue_asset_source.mjs';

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

const writeRecords = (root, records) => writeFile(
  path.join(root, '累计记录', '角色记录.json'),
  `${JSON.stringify(records, null, 2)}\n`,
  'utf8'
);

test('image queue source requires bounded integer first-requirement coordinates', async (context) => {
  const cache = await mkdtemp(path.join(os.tmpdir(), 'ka-image-queue-source-'));
  context.after(() => rm(cache, { recursive: true, force: true }));
  await mkdir(path.join(cache, '累计记录'), { recursive: true });
  await writeRecords(cache, [{
    assetId: 'CHAR-001-EP1',
    firstRequiredEpisode: '1',
    firstRequiredOrder: 1
  }]);

  await assert.rejects(
    readOrderedAssetRecords(cache, ['角色']),
    /firstRequiredEpisode\/firstRequiredOrder/u
  );
});

test('image queue source sorts validated coordinates deterministically', async (context) => {
  const cache = await mkdtemp(path.join(os.tmpdir(), 'ka-image-queue-source-'));
  context.after(() => rm(cache, { recursive: true, force: true }));
  await mkdir(path.join(cache, '累计记录'), { recursive: true });
  await writeRecords(cache, [
    { assetId: 'CHAR-002-EP2', firstRequiredEpisode: 2, firstRequiredOrder: 1 },
    { assetId: 'CHAR-001-EP1', firstRequiredEpisode: 1, firstRequiredOrder: 1 }
  ]);

  const records = await readOrderedAssetRecords(cache, ['角色']);
  assert.deepEqual(records.get('角色').map((record) => record.assetId), [
    'CHAR-001-EP1',
    'CHAR-002-EP2'
  ]);
});

test('image queue source loads a compact external binding from its dedicated registration store', async (context) => {
  const cache = await mkdtemp(path.join(os.tmpdir(), 'ka-image-queue-source-'));
  context.after(() => rm(cache, { recursive: true, force: true }));
  await writeFile(
    path.join(cache, '外部资产注册.json'),
    `${JSON.stringify(registration, null, 2)}\n`,
    'utf8'
  );

  const loaded = await readExternalAssetRegistration(cache, {
    assetRegistration: externalAssetRegistrationBinding(registration)
  }, sheets);

  assert.deepEqual(loaded, registration);
});

test('image queue source rejects a dedicated registration store that does not match its queue binding', async (context) => {
  const cache = await mkdtemp(path.join(os.tmpdir(), 'ka-image-queue-source-'));
  context.after(() => rm(cache, { recursive: true, force: true }));
  await writeFile(
    path.join(cache, '外部资产注册.json'),
    `${JSON.stringify({ ...registration, sha256: 'b'.repeat(64) }, null, 2)}\n`,
    'utf8'
  );

  await assert.rejects(
    readExternalAssetRegistration(cache, {
      assetRegistration: externalAssetRegistrationBinding(registration)
    }, sheets),
    /与出图队列绑定不一致/u
  );
});
