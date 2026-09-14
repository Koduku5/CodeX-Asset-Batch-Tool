import assert from 'node:assert/strict';
import test from 'node:test';
import { runResolutionRequests } from '../src/server/screenplay-pipeline/resolution-requests.mjs';
import { createNarrativeRequests } from '../src/server/screenplay-pipeline/narrative-requests.mjs';

const storage = () => {
  const records = new Map();
  return { records, readCheckpoint: async key => structuredClone(records.get(key) ?? null),
    writeCheckpoint: async (key, value) => { records.set(key, structuredClone(value)); } };
};
const task = id => ({ taskId: id, resultKey: id.repeat(64), familyKeys: [id.repeat(64)], input: { id },
  validation: { kind: 'test' } });
const validateResult = result => {
  if (result.valid !== true) throw Object.assign(new Error('invalid task'), { code: 'TASK_INVALID' });
  return result;
};
const dependencies = db => ({ ...db, maximumConcurrentTasks: 2, validateResult,
  makeInvocation: tasks => ({ ids: tasks.map(item => item.taskId) }) });

test('a final review technical failure is durable and never loops automatically or becomes ambiguity', async () => {
  const db = storage(); let calls = 0;
  const finalTask = { ...task('a'), validation: { finalReview: true } };
  const options = { ...dependencies(db), packets: [[finalTask]], runTurn: async () => {
    calls++; throw Object.assign(new Error('network failed'), { code: 'ECONNRESET', outcomeUnknown: false });
  } };
  await assert.rejects(runResolutionRequests(options), { retriesExhausted: true, failureCode: 'ECONNRESET' });
  await assert.rejects(runResolutionRequests(options), { retriesExhausted: true });
  assert.equal(calls, 1);
  assert.equal(await db.readCheckpoint(finalTask.resultKey), null);
  const budget = await db.readCheckpoint(finalTask.familyKeys[0] + '-retry');
  assert.equal(budget.failures, 1); assert.equal(budget.finalReviewBlocked, true);
});

test('a peer stopping an unsubmitted resolution request cannot spend its failure budget', async () => {
  const db = storage(), calls = [];
  let releaseB;
  const blocked = new Promise(resolve => { releaseB = resolve; });
  await assert.rejects(runResolutionRequests({ ...dependencies(db), packets: [[task('a')], [task('b')]],
    runTurn: async (input, control) => {
      if (input.ids[0] === 'b') await blocked;
      await control.assertCanStart();
      calls.push(input.ids[0]);
      if (calls.length === 6) setImmediate(releaseB);
      throw new Error('network');
    }
  }), { retriesExhausted: true });
  assert.deepEqual(calls, Array(6).fill('a'));
  assert.equal((await db.readCheckpoint('b'.repeat(64) + '-retry')).failures, 0);
  assert.equal([...db.records.values()].some(record => record?.tasks?.some(item => item.taskId === 'b')), false);
});

test('an unsubmitted importance batch retains its entire budget when a peer exhausts retries', async () => {
  const db = storage(), calls = [];
  let releaseB;
  const blocked = new Promise(resolve => { releaseB = resolve; });
  const requests = createNarrativeRequests({ ...db, scope: 'test', runTurn: async (input, control) => {
    if (input.id === 'b') await blocked;
    await control.assertCanStart(); calls.push(input.id);
    if (calls.length === 6) setImmediate(releaseB);
    throw new Error('network');
  } });
  const outcomes = await Promise.allSettled(['a', 'b'].map(id => requests.ask({
    key: id, forms: [{ formId: id }], invocation: { id }, validate: output => output
  })));
  assert.deepEqual(calls, Array(6).fill('a'));
  assert.equal(outcomes[0].reason.retriesExhausted, true);
  assert.equal(outcomes[1].reason.code, 'MATCHING_PEER_BLOCKED');
  assert.equal(await requests.hasFailure([{ formId: 'b' }]), false);
});

test('partial completed answers preserve A, charge only B, and keep C semantic work separate from failures', async () => {
  const db = storage(); let calls = 0;
  const inputs = [];
  const results = await runResolutionRequests({ ...dependencies(db), packets: [[task('a'), task('b'), task('c')]],
    runTurn: async input => {
      calls++; inputs.push(input.ids);
      if (calls === 5) assert.deepEqual(input.retryFeedback, [{ taskId: 'b', errors: [{ code: 'TASK_INVALID', message: 'invalid task' }] }]);
      if (calls < 4) throw Object.assign(new Error('network'), { outcomeUnknown: false });
      if (calls === 4) return { results: [{ taskId: 'a', valid: true }, { taskId: 'b', valid: false },
        { taskId: 'c', valid: true, status: 'needs_context' }] };
      return { results: [{ taskId: 'b', valid: true }] };
    } });
  assert.equal(results.length, 3); assert.equal(calls, 5);
  assert.deepEqual(inputs.at(-1), ['b']);
  const failures = [...db.records.entries()].filter(([key]) => key.endsWith('-retry')).map(([, value]) => value.failures).sort();
  assert.deepEqual(failures, [3, 3, 4]);
  // New material and regrouping do not reset the original family's budget.
  await assert.rejects(runResolutionRequests({ ...dependencies(db), packets: [[{ ...task('b'), resultKey: 'd'.repeat(64) }]],
    runTurn: async () => { calls++; throw Object.assign(new Error('network'), { outcomeUnknown: false }); }
  }), { retriesExhausted: true });
  assert.equal(calls, 7);
});

test('unknown shared turn retains one receipt and cannot be replaced or charged', async () => {
  const db = storage(); let calls = 0;
  const options = { ...dependencies(db), packets: [[task('a'), task('b')]], runTurn: async (_, control) => {
    calls++;
    await control.recordThreadIdentity({ threadId: 'thread' });
    await control.recordDispatchIntent({ threadId: 'thread' });
    await control.recordInvocationIdentity({ threadId: 'thread', turnId: 'turn' });
    throw Object.assign(new Error('unknown'), { outcomeUnknown: true });
  } };
  await assert.rejects(runResolutionRequests(options), { outcomeUnknown: true });
  await assert.rejects(runResolutionRequests(options), { outcomeUnknown: true });
  assert.equal(calls, 1);
  const receipts = [...db.records.entries()].filter(([key]) => key.endsWith('-request'));
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0][1].pending.turnId, 'turn');
  assert.ok([...db.records.entries()].filter(([key]) => key.endsWith('-retry')).every(([, state]) => state.failures === 0));
});

test('failure holds unrelated queued requests while already running sibling success is saved', async () => {
  const db = storage(); let releaseSibling; const sibling = new Promise(resolve => { releaseSibling = resolve; });
  const calls = [];
  await assert.rejects(runResolutionRequests({ ...dependencies(db), packets: [[task('a')], [task('b')], [task('c')]],
    runTurn: async input => {
      calls.push(input.ids[0]);
      if (input.ids[0] === 'a') { releaseSibling(); throw Object.assign(new Error('bad'), { outcomeUnknown: false }); }
      await sibling; return { results: [{ taskId: input.ids[0], valid: true }] };
    }
  }), { retriesExhausted: true });
  assert.equal(calls.filter(id => id === 'a').length, 6);
  assert.equal(calls.filter(id => id === 'b').length, 1);
  assert.equal(calls.includes('c'), false);
  assert.equal((await db.readCheckpoint(task('b').resultKey)).valid, true);
});
