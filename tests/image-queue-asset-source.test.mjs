import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { readOrderedAssetRecords } from '../engine/scripts/lib/image_queue_asset_source.mjs';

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
