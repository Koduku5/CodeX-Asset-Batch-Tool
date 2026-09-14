import assert from 'node:assert/strict';
import test from 'node:test';
import { runResolutionRequests } from '../src/server/screenplay-pipeline/resolution-requests.mjs';

const task = id => ({ taskId: id, resultKey: id, familyKeys: [id], input: {}, validation: {} });
const store = () => {
  const records = new Map();
  return { records, readCheckpoint: async key => structuredClone(records.get(key) ?? null),
    writeCheckpoint: async (key, value) => { records.set(key, structuredClone(value)); } };
};
const options = db => ({ ...db, maximumConcurrentTasks: 2, validateResult: value => value,
  makeInvocation: tasks => ({ ids: tasks.map(task => task.taskId) }) });

test('partial progress counts logical answers, exact running requests and source requests separately', async () => {
  const db = store(), progress = [];
  db.records.set('cached', { taskId: 'cached', status: 'decided', requestedContexts: [] });
  await runResolutionRequests({ ...options(db), packets: [[task('cached')], [task('a'), task('b')]],
    onProgress: value => { progress.push(value); },
    runTurn: async (input, control) => {
      await control.recordInvocationIdentity({ threadId: 't', turnId: 'one' });
      assert.equal(progress.at(-1).activeRequests, 1);
      assert.equal(progress.at(-1).completedTasks, 1);
      return { results: input.ids.map(id => ({ taskId: id, status: 'needs_context',
        requestedContexts: id === 'a' ? [{}] : [] })) };
    } });
  assert.equal(progress[0].completedTasks, 1);
  assert.equal(progress[0].totalTasks, 3);
  assert.equal(progress.at(-1).completedTasks, 3);
  assert.equal(progress.at(-1).activeRequests, 0);
  assert.equal(progress.at(-1).contextRequests, 1, 'association-only output does not need source reading');
  assert.ok(Date.parse(progress.at(-1).lastResultAt));
});

test('more than 256 sequential turns settle only after durable receipts; unknown outcomes stay active', async () => {
  const db = store(), active = new Set(); let peak = 0;
  const control = {
    recordInvocationIdentity: async ({ turnId }) => {
      assert.ok(active.size < 256, 'historical turns must not fill the active cap');
      active.add(turnId); peak = Math.max(peak, active.size);
    },
    settleInvocationIdentity: async identity => {
      assert.ok([...db.records.values()].some(record => !record?.pending && record?.identity?.turnId === identity.turnId
        && (record.output || record.failure)), 'physical receipt must already be durable');
      active.delete(identity.turnId);
    }
  };
  await runResolutionRequests({ ...options(db), control,
    packets: Array.from({ length: 300 }, (_, i) => [task(`task-${i}`)]),
    runTurn: async (input, taskControl) => {
      await taskControl.recordInvocationIdentity({ threadId: 't', turnId: input.ids[0] });
      return { results: [{ taskId: input.ids[0], status: 'decided', requestedContexts: [] }] };
    } });
  assert.equal(active.size, 0); assert.ok(peak <= 2);
  await assert.rejects(runResolutionRequests({ ...options(db), control, packets: [[task('unknown')]],
    runTurn: async (_, taskControl) => {
      await taskControl.recordInvocationIdentity({ threadId: 't', turnId: 'unknown' });
      throw Object.assign(new Error('no terminal receipt'), { outcomeUnknown: true });
    } }), { outcomeUnknown: true });
  assert.deepEqual([...active], ['unknown']);
});
