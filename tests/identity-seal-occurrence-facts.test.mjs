import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { IdentitySealStore } from '../src/server/screenplay-pipeline/identity-seal-store.mjs';

test('identity seal publishes a dedicated occurrence-facts JSON projection', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-identity-seal-facts-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'cache', 'screenplay', '.runtime', 'transactions'), { recursive: true });
  const store = new IdentitySealStore(root);
  const sealed = await store.seal({
    sourceDraft: {
      revisionId: '00000000-0000-4000-8000-000000000001',
      draftHash: 'a'.repeat(64)
    },
    sourcePartition: {
      revisionId: '00000000-0000-4000-8000-000000000002',
      partitionHash: 'b'.repeat(64)
    },
    operationId: 'seal-separated-occurrence-facts',
    planHash: 'c'.repeat(64),
    allocatePublication: () => ({
      assets: [{
        draftAssetId: 'draft-linqingxue',
        candidateIds: ['candidate-ep1'],
        assetId: 'CHAR-001-EP1',
        category: 'characters',
        assetName: '林清雪',
        scriptSetting: '清冷绝艳',
        appearanceCount: 1,
        sourceOrder: 1
      }],
      occurrenceFacts: [{
        assetId: 'CHAR-001-EP1',
        episodeIndex: 1,
        sceneIndex: 3,
        text: '林清雪走在林荫道上时目不斜视。'
      }]
    })
  });

  assert.equal(sealed.version, 2);
  assert.equal(Object.hasOwn(sealed.assets[0], 'occurrenceFacts'), false);
  assert.deepEqual(sealed.occurrenceFacts, [{
    assetId: 'CHAR-001-EP1',
    episodeIndex: 1,
    sceneIndex: 3,
    text: '林清雪走在林荫道上时目不斜视。'
  }]);
  assert.deepEqual(await store.readCurrent(), sealed);
  assert.deepEqual(JSON.parse(await readFile(
    join(root, 'cache', 'screenplay', '出场事实.json'),
    'utf8'
  )), {
    version: 1,
    kind: 'screenplay-occurrence-facts',
    sourceSeal: { sealId: sealed.sealId, sealHash: sealed.sealHash },
    facts: [{
      assetId: 'CHAR-001-EP1',
      assetName: '林清雪',
      category: 'characters',
      episodeIndex: 1,
      sceneIndex: 3,
      text: '林清雪走在林荫道上时目不斜视。'
    }]
  });
});
