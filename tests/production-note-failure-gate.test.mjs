import assert from 'node:assert/strict';
import test from 'node:test';
import { runProductionNoteWorkers } from '../src/server/screenplay-pipeline/production-note-workers.mjs';
import { runProductionNoteDraftWorkers } from '../src/server/screenplay-pipeline/production-note-draft-runner.mjs';
import { generateProductionNoteForAsset } from '../src/server/screenplay-pipeline/production-note-service.mjs';

test('stopping queued production notes does not misreport them as failed model calls', async () => {
  const started = [];
  await assert.rejects(runProductionNoteWorkers({ workerCount: 2,
    workUnits: [{ assetId: 'failed', retrying: true }, { assetId: 'queued' }],
    runUnit: async unit => { started.push(unit.assetId); throw new Error('six attempts exhausted'); }
  }), error => {
    assert.deepEqual(error.failures.map(item => item.assetId), ['failed']);
    return true;
  });
  assert.deepEqual(started, ['failed']);
});

test('an undispatched note never inherits a peer unknown turn identity', async () => {
  const assets = ['a', 'b'].map(assetId => ({ assetId, assetName: assetId, category: 'characters', scriptSetting: 'setting' }));
  const document = { entries: assets.map(({ assetId }) => ({ assetId, completed: false, attemptCount: 0 })) };
  const entry = assetId => document.entries.find(item => item.assetId === assetId);
  const calls = [];
  const lifecycle = [];
  let promptReads = 0;
  let releaseB;
  const unblockB = new Promise(resolve => { releaseB = resolve; });
  const draftStore = {
    readCurrent: async () => ({ document: structuredClone(document) }),
    recordAttempt: async ({ assetId }) => { entry(assetId).attemptCount++; },
    armDispatch: async ({ assetId, operationId }) => {
      entry(assetId).uncertainDispatch = { operationId, status: 'dispatch_armed', threadId: null, turnId: null };
    },
    recordUnknownOutcome: async ({ assetId, operationId, threadId, turnId }) => {
      entry(assetId).uncertainDispatch = { operationId, status: 'outcome_unknown', threadId, turnId };
      setImmediate(releaseB);
      return { entry: structuredClone(entry(assetId)) };
    }
  };
  await assert.rejects(runProductionNoteDraftWorkers({
    workspace: {},
    supervisor: {
      recover: async () => { lifecycle.push('recover'); },
      runAdmittedWork: async (_identity, operation) => {
        lifecycle.push('admit');
        return operation({
          authorizeNewWork: async () => {}, authorizeCompletion: async () => {}, commit: action => action()
        });
      }
    },
    projectId: 'p', operationId: 'o', approvedAssets: assets,
    world: { genre: 'urban', content: 'world' }, sourceSeal: {}, draftStore,
    runWithAgentSession: (_identity, operation) => operation(), authorizeStageNewWork: async () => {},
    readProductionNotePrompt: async () => { if (++promptReads === 2) await unblockB; return 'prompt'; },
    runProductionNoteTurn: async invocation => {
      calls.push(invocation.input.assetId);
      throw Object.assign(new Error('lost response'), { outcomeUnknown: true, threadId: 'thread-a', turnId: 'turn-a' });
    },
    reconcileProductionNoteTurn: async () => ({ status: 'outcome_unknown' }), generateProductionNoteForAsset
  }), error => {
    assert.deepEqual(error.failures.map(item => item.assetId), ['a']);
    assert.equal(error.errors[0].outcomeUnknown, true);
    assert.equal(error.errors[0].threadId, 'thread-a');
    return true;
  });
  assert.deepEqual(calls, ['a']);
  assert.equal(lifecycle[0], 'recover');
  assert.ok(lifecycle.includes('admit'));
  assert.equal(promptReads, 2);
  assert.equal(entry('b').attemptCount, 1);
  assert.equal(entry('b').uncertainDispatch, undefined);
  assert.equal(entry('a').uncertainDispatch.threadId, 'thread-a');
  assert.equal(entry('a').uncertainDispatch.turnId, 'turn-a');
});

test('an admitted note waiting to dispatch keeps its pending state when a peer stops the queue', async () => {
  let releasePeer;
  const ready = new Promise(resolve => { releasePeer = resolve; });
  await assert.rejects(runProductionNoteWorkers({ workerCount: 2,
    workUnits: [{ assetId: 'failed' }, { assetId: 'admitted' }],
    runUnit: async (unit, _index, gate) => {
      if (unit.assetId === 'failed') {
        await ready; gate.failed();
        throw Object.assign(new Error('outcome unknown'), { outcomeUnknown: true, threadId: 'thread-a', turnId: 'turn-a' });
      }
      releasePeer();
      await new Promise(resolve => setImmediate(resolve));
      await assert.rejects(gate.assertCanStart(), error => {
        assert.equal(error.code, 'PRODUCTION_NOTE_PEER_BLOCKED');
        assert.equal(error.outcomeUnknown, undefined);
        assert.equal(error.threadId, undefined);
        assert.equal(error.turnId, undefined);
        throw error;
      });
    }
  }), error => {
    assert.deepEqual(error.failures.map(item => item.assetId), ['failed']);
    return true;
  });
});

test('production-note workers match the saved processing speed instead of overfilling the waiter queue', async () => {
  const assets = Array.from({ length: 4 }, (_, index) => ({
    assetId: `asset-${index + 1}`,
    assetName: `asset-${index + 1}`,
    category: 'props',
    scriptSetting: 'setting'
  }));
  const document = {
    entries: assets.map(({ assetId }) => ({ assetId, completed: false, attemptCount: 0 }))
  };
  const entry = assetId => document.entries.find(item => item.assetId === assetId);
  let active = 0;
  let maximumActive = 0;
  let releaseFirstWave;
  const firstWave = new Promise(resolve => { releaseFirstWave = resolve; });
  const draftStore = {
    readCurrent: async () => ({ document: structuredClone(document) }),
    recordAttempt: async ({ assetId }) => { entry(assetId).attemptCount += 1; },
    addProductionNotes: async ({ assetId, productionNotes }) => {
      Object.assign(entry(assetId), { completed: true, productionNotes });
      return { entry: structuredClone(entry(assetId)) };
    }
  };
  const result = await runProductionNoteDraftWorkers({
    workspace: {},
    supervisor: {
      recover: async () => {},
      syncProcessingSpeed: async () => 2,
      runAdmittedWork: async (_identity, operation) => operation({
        authorizeNewWork: async () => {},
        authorizeCompletion: async () => {},
        commit: action => action()
      })
    },
    projectId: 'p',
    operationId: 'o',
    approvedAssets: assets,
    world: { genre: 'urban', content: 'world' },
    sourceSeal: {},
    draftStore,
    runWithAgentSession: async (_identity, operation) => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      if (active === 2) releaseFirstWave();
      await firstWave;
      try { return await operation(); }
      finally { active -= 1; }
    },
    authorizeStageNewWork: async () => {},
    readProductionNotePrompt: async () => 'unused',
    runProductionNoteTurn: async () => { throw new Error('unused'); },
    reconcileProductionNoteTurn: async () => { throw new Error('unused'); },
    generateProductionNoteForAsset,
    initialNotesByAssetId: Object.fromEntries(assets.map(({ assetId }) => [assetId, `note-${assetId}`]))
  });
  assert.equal(maximumActive, 2);
  assert.equal(result.completed, true);
  assert.deepEqual(result.assets.map(asset => asset.productionNotes), assets.map(({ assetId }) => `note-${assetId}`));
});

test('a pre-thread unknown outcome is settled as rejected before a safe retry', async () => {
  const asset = { assetId: 'asset-a', assetName: 'asset-a', category: 'props', scriptSetting: 'setting' };
  const document = { entries: [{
    assetId: asset.assetId,
    completed: false,
    attemptCount: 1,
    uncertainDispatch: { operationId: 'old-operation', status: 'outcome_unknown', threadId: null, turnId: null }
  }] };
  const settled = [];
  const draftStore = {
    readCurrent: async () => ({ document: structuredClone(document) }),
    clearSettledDispatch: async input => {
      settled.push(input);
      delete document.entries[0].uncertainDispatch;
    },
    recordAttempt: async () => { document.entries[0].attemptCount += 1; },
    addProductionNotes: async ({ productionNotes }) => {
      Object.assign(document.entries[0], { completed: true, productionNotes });
      return { entry: structuredClone(document.entries[0]) };
    }
  };
  await runProductionNoteDraftWorkers({
    workspace: {},
    supervisor: {
      recover: async () => {},
      syncProcessingSpeed: async () => 1,
      runAdmittedWork: async (_identity, operation) => operation({
        authorizeNewWork: async () => {}, authorizeCompletion: async () => {}, commit: action => action()
      })
    },
    projectId: 'p', operationId: 'new-operation', approvedAssets: [asset],
    world: { genre: 'urban', content: 'world' }, sourceSeal: {}, draftStore,
    runWithAgentSession: (_identity, operation) => operation(), authorizeStageNewWork: async () => {},
    readProductionNotePrompt: async () => 'unused',
    runProductionNoteTurn: async () => { throw new Error('unused'); },
    reconcileProductionNoteTurn: async () => { throw new Error('must not reconcile without a thread'); },
    generateProductionNoteForAsset,
    initialNotesByAssetId: { [asset.assetId]: 'safe retry note' }
  });
  assert.equal(settled.length, 1);
  assert.equal(settled[0].operationId, 'old-operation');
  assert.equal(settled[0].turnStatus, 'rejected');
  assert.equal(settled[0].threadId, null);
  assert.equal(settled[0].turnId, null);
  assert.equal(document.entries[0].productionNotes, 'safe retry note');
});

test('an empty durable thread is settled as rejected before a safe retry', async () => {
  const asset = { assetId: 'asset-a', assetName: 'asset-a', category: 'props', scriptSetting: 'setting' };
  const document = { entries: [{
    assetId: asset.assetId,
    completed: false,
    attemptCount: 1,
    uncertainDispatch: { operationId: 'old-operation', status: 'outcome_unknown', threadId: 'empty-thread', turnId: null }
  }] };
  const settled = [];
  const draftStore = {
    readCurrent: async () => ({ document: structuredClone(document) }),
    clearSettledDispatch: async input => {
      settled.push(input);
      delete document.entries[0].uncertainDispatch;
    },
    recordAttempt: async () => { document.entries[0].attemptCount += 1; },
    addProductionNotes: async ({ productionNotes }) => {
      Object.assign(document.entries[0], { completed: true, productionNotes });
      return { entry: structuredClone(document.entries[0]) };
    }
  };
  await runProductionNoteDraftWorkers({
    workspace: {},
    supervisor: {
      recover: async () => {},
      syncProcessingSpeed: async () => 1,
      runAdmittedWork: async (_identity, operation) => operation({
        authorizeNewWork: async () => {}, authorizeCompletion: async () => {}, commit: action => action()
      })
    },
    projectId: 'p', operationId: 'new-operation', approvedAssets: [asset],
    world: { genre: 'urban', content: 'world' }, sourceSeal: {}, draftStore,
    runWithAgentSession: (_identity, operation) => operation(), authorizeStageNewWork: async () => {},
    readProductionNotePrompt: async () => 'unused',
    runProductionNoteTurn: async () => { throw new Error('unused'); },
    reconcileProductionNoteTurn: async () => ({
      status: 'terminal_reconciled', threadId: 'empty-thread', turnId: null, turnStatus: 'rejected'
    }),
    generateProductionNoteForAsset,
    initialNotesByAssetId: { [asset.assetId]: 'safe retry note' }
  });
  assert.equal(settled.length, 1);
  assert.equal(settled[0].turnStatus, 'rejected');
  assert.equal(settled[0].threadId, 'empty-thread');
  assert.equal(settled[0].turnId, null);
  assert.equal(document.entries[0].productionNotes, 'safe retry note');
});
