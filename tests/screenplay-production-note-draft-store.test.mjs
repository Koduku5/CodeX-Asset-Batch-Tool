import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ProductionNoteDraftStore } from '../src/server/screenplay-pipeline/production-note-draft-store.mjs';

const assets = [{
  assetId: 'CHAR-001',
  category: 'characters',
  assetName: '林默',
  scriptSetting: '',
  appearanceCount: 1,
  sourceOrder: 1
}, {
  assetId: 'PROP-001',
  category: 'props',
  assetName: '铜钥匙',
  scriptSetting: '旧铜制钥匙',
  appearanceCount: 1,
  sourceOrder: 2
}];

test('production-note drafts persist only notes and completion retry metadata by asset id', async (context) => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'ka-production-note-draft-'));
  context.after(() => rm(projectRoot, { recursive: true, force: true }));
  const sourceSeal = { sealId: 'seal-1', sealHash: 'a'.repeat(64) };
  const store = new ProductionNoteDraftStore(projectRoot);
  await store.initialize({ sourceSeal, assetIds: assets.map(({ assetId }) => assetId) });

  await Promise.all(assets.map(async (asset, index) => {
    await store.recordAttempt({ sourceSeal, assetId: asset.assetId });
    if (index === 1) await store.recordAttempt({ sourceSeal, assetId: asset.assetId });
    await store.addProductionNotes({
      sourceSeal,
      assetId: asset.assetId,
      productionNotes: `${asset.assetName}制作说明`
    });
  }));

  const restarted = await new ProductionNoteDraftStore(projectRoot).readCurrent();
  assert.equal(Object.hasOwn(restarted.document, 'assets'), false);
  assert.deepEqual(restarted.document.entries, [
    {
      assetId: 'CHAR-001', productionNotes: '林默制作说明',
      completed: true, attemptCount: 1
    },
    {
      assetId: 'PROP-001', productionNotes: '铜钥匙制作说明',
      completed: true, attemptCount: 2
    }
  ]);
  await assert.rejects(
    readFile(join(projectRoot, 'cache', 'screenplay', '正式资产.json'), 'utf8'),
    { code: 'ENOENT' }
  );
});

test('a pre-dispatch arm survives restart, upgrades to exact identity, and clears with the note commit', async (context) => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'ka-production-note-armed-'));
  context.after(() => rm(projectRoot, { recursive: true, force: true }));
  const sourceSeal = { sealId: 'seal-armed', sealHash: 'd'.repeat(64) };
  const operationId = 'notes-stage-armed:note:1:CHAR-001';
  const store = new ProductionNoteDraftStore(projectRoot);
  await store.initialize({ sourceSeal, assetIds: ['CHAR-001'] });
  await store.recordAttempt({ sourceSeal, assetId: 'CHAR-001' });
  await store.armDispatch({ sourceSeal, assetId: 'CHAR-001', operationId });

  const restarted = new ProductionNoteDraftStore(projectRoot);
  assert.deepEqual((await restarted.readCurrent()).document.entries[0].uncertainDispatch, {
    operationId, status: 'dispatch_armed', threadId: null, turnId: null
  });
  await assert.rejects(
    restarted.recordAttempt({ sourceSeal, assetId: 'CHAR-001' }),
    { code: 'PRODUCTION_NOTE_INVOCATION_OUTCOME_UNKNOWN' }
  );

  await restarted.recordDispatchIdentity({
    sourceSeal,
    assetId: 'CHAR-001',
    operationId,
    threadId: 'thread-armed',
    turnId: 'turn-armed'
  });
  assert.deepEqual((await restarted.readCurrent()).document.entries[0].uncertainDispatch, {
    operationId,
    status: 'outcome_unknown',
    threadId: 'thread-armed',
    turnId: 'turn-armed'
  });
  await assert.rejects(restarted.addProductionNotes({
    sourceSeal,
    assetId: 'CHAR-001',
    operationId: 'another-operation',
    productionNotes: '不得接受错误 dispatch 的结果。'
  }), { code: 'PRODUCTION_NOTE_INVOCATION_OUTCOME_UNKNOWN' });

  await restarted.addProductionNotes({
    sourceSeal,
    assetId: 'CHAR-001',
    operationId,
    productionNotes: '深色常服，轮廓清楚。'
  });
  assert.deepEqual((await restarted.readCurrent()).document.entries[0], {
    assetId: 'CHAR-001',
    productionNotes: '深色常服，轮廓清楚。',
    completed: true,
    attemptCount: 1
  });
});

test('an unknown production-note dispatch survives restart and only a proved failed terminal clears it', async (context) => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'ka-production-note-unknown-'));
  context.after(() => rm(projectRoot, { recursive: true, force: true }));
  const sourceSeal = { sealId: 'seal-unknown', sealHash: 'b'.repeat(64) };
  const store = new ProductionNoteDraftStore(projectRoot);
  await store.initialize({ sourceSeal, assetIds: ['CHAR-001'] });
  await store.recordAttempt({ sourceSeal, assetId: 'CHAR-001' });
  await store.recordUnknownOutcome({
    sourceSeal,
    assetId: 'CHAR-001',
    operationId: 'notes-stage-1:note:1:CHAR-001',
    threadId: 'thread-note-unknown',
    turnId: 'turn-note-unknown'
  });

  const restarted = new ProductionNoteDraftStore(projectRoot);
  assert.deepEqual((await restarted.readCurrent()).document.entries[0], {
    assetId: 'CHAR-001',
    productionNotes: '',
    completed: false,
    attemptCount: 1,
    uncertainDispatch: {
      operationId: 'notes-stage-1:note:1:CHAR-001',
      status: 'outcome_unknown',
      threadId: 'thread-note-unknown',
      turnId: 'turn-note-unknown'
    }
  });
  await assert.rejects(
    restarted.recordAttempt({ sourceSeal, assetId: 'CHAR-001' }),
    { code: 'PRODUCTION_NOTE_INVOCATION_OUTCOME_UNKNOWN' }
  );
  await assert.rejects(async () => restarted.clearUnknownOutcome({
    sourceSeal,
    assetId: 'CHAR-001',
    operationId: 'notes-stage-1:note:1:CHAR-001',
    threadId: 'thread-note-unknown',
    turnId: 'turn-note-unknown',
    turnStatus: 'completed'
  }), { code: 'PRODUCTION_NOTE_INVOCATION_OUTCOME_UNKNOWN' });

  await restarted.clearUnknownOutcome({
    sourceSeal,
    assetId: 'CHAR-001',
    operationId: 'notes-stage-1:note:1:CHAR-001',
    threadId: 'thread-note-unknown',
    turnId: 'turn-note-unknown',
    turnStatus: 'interrupted'
  });
  await restarted.recordAttempt({ sourceSeal, assetId: 'CHAR-001' });
  assert.deepEqual((await restarted.readCurrent()).document.entries[0], {
    assetId: 'CHAR-001', productionNotes: '', completed: false, attemptCount: 2
  });
});

test('an identityless pre-thread outcome can be settled only as rejected', async (context) => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'ka-production-note-identityless-'));
  context.after(() => rm(projectRoot, { recursive: true, force: true }));
  const sourceSeal = { sealId: 'seal-identityless', sealHash: 'c'.repeat(64) };
  const store = new ProductionNoteDraftStore(projectRoot);
  await store.initialize({ sourceSeal, assetIds: ['CHAR-001'] });
  await store.recordAttempt({ sourceSeal, assetId: 'CHAR-001' });
  await store.recordUnknownOutcome({
    sourceSeal,
    assetId: 'CHAR-001',
    operationId: 'notes-stage-identityless:note:1:CHAR-001',
    threadId: null,
    turnId: null
  });

  const uncertain = (await new ProductionNoteDraftStore(projectRoot).readCurrent())
    .document.entries[0].uncertainDispatch;
  assert.deepEqual(uncertain, {
    operationId: 'notes-stage-identityless:note:1:CHAR-001',
    status: 'outcome_unknown',
    threadId: null,
    turnId: null
  });
  await assert.rejects(
    store.recordAttempt({ sourceSeal, assetId: 'CHAR-001' }),
    { code: 'PRODUCTION_NOTE_INVOCATION_OUTCOME_UNKNOWN' }
  );
  await assert.rejects(async () => store.clearSettledDispatch({
    sourceSeal,
    assetId: 'CHAR-001',
    operationId: 'notes-stage-identityless:note:1:CHAR-001',
    threadId: null,
    turnId: null,
    turnStatus: 'interrupted'
  }), { code: 'PRODUCTION_NOTE_INVOCATION_OUTCOME_UNKNOWN' });
  await store.clearSettledDispatch({
    sourceSeal,
    assetId: 'CHAR-001',
    operationId: 'notes-stage-identityless:note:1:CHAR-001',
    threadId: null,
    turnId: null,
    turnStatus: 'rejected'
  });
  assert.equal((await store.readCurrent()).document.entries[0].uncertainDispatch, undefined);
});
