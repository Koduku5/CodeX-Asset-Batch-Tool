import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { IdentitySealStore } from '../src/server/screenplay-pipeline/identity-seal-store.mjs';

const publication = (assetId) => ({ assets: [{
  draftAssetId: 'draft-person', candidateIds: ['candidate-person'], assetId,
  category: 'characters', assetName: '小明', scriptSetting: '校服', appearanceCount: 1, sourceOrder: 1
}], occurrenceFacts: [{ assetId, episodeIndex: 30, sceneIndex: 1, text: '小明来到门前。' }] });

test('season-suffixed seals recover after a transaction interruption without reallocating IDs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-season-seal-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'cache/screenplay/.runtime/transactions'), { recursive: true });
  const request = {
    sourceDraft: { revisionId: '00000000-0000-4000-8000-000000000001', draftHash: 'a'.repeat(64) },
    sourcePartition: { revisionId: '00000000-0000-4000-8000-000000000002', partitionHash: 'b'.repeat(64) },
    operationId: 'season-seal-recovery', planHash: 'c'.repeat(64),
    allocatePublication: () => publication('CHAR-050-EP30-S01')
  };
  let interrupted = false;
  await assert.rejects(new IdentitySealStore(root, { maybeFault: async (point) => {
    if (point === 'after_seal_transaction_target_applied' && !interrupted) {
      interrupted = true; throw new Error('interrupt numbered publication');
    }
  } }).seal(request), /interrupt numbered publication/);
  const store = new IdentitySealStore(root);
  const result = await store.seal(request);
  assert.equal(result.assets[0].assetId, 'CHAR-050-EP30-S01');
  assert.deepEqual(await store.readCurrent(), result);
  assert.deepEqual(await store.seal(request), result);
});

test('a pre-upgrade precommit retains its frozen IDs instead of adopting new season numbering', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-legacy-seal-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'cache/screenplay/.runtime/transactions'), { recursive: true });
  const request = {
    sourceDraft: { revisionId: '00000000-0000-4000-8000-000000000001', draftHash: 'a'.repeat(64) },
    sourcePartition: { revisionId: '00000000-0000-4000-8000-000000000002', partitionHash: 'b'.repeat(64) },
    operationId: 'legacy-seal', planHash: 'c'.repeat(64), allocatePublication: () => publication('CHAR-001-EP30')
  };
  await assert.rejects(new IdentitySealStore(root, { maybeFault: async (point) => {
    if (point === 'after_seal_precommit') throw new Error('legacy precommit');
  } }).seal(request), /legacy precommit/);
  const recovered = await new IdentitySealStore(root).seal({ ...request, planHash: 'd'.repeat(64),
    legacyPlan: { planHash: request.planHash, allocatePublication: request.allocatePublication },
    allocatePublication: () => publication('CHAR-050-EP30-S01') });
  assert.equal(recovered.assets[0].assetId, 'CHAR-001-EP30');
});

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
