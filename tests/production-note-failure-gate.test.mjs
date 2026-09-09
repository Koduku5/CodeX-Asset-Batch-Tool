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
    supervisor: { runAdmittedWork: async (_identity, operation) => operation({
      authorizeNewWork: async () => {}, authorizeCompletion: async () => {}, commit: action => action()
    }) },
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
