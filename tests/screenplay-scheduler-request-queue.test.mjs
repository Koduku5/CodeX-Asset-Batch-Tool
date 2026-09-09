import assert from 'node:assert/strict';
import test from 'node:test';
import { createSchedulerRequestQueue } from '../src/server/screenplay-pipeline/scheduler-request-queue.mjs';

test('a failed owner request is drained before the next request and does not poison the local queue', async () => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const events = [];
  const failure = new Error('owner failed');
  const queue = createSchedulerRequestQueue(async ({ operationId }) => {
    events.push(`start:${operationId}`);
    if (operationId === 'first') {
      try { await held; throw failure; } finally { events.push('drained:first'); }
    }
    return operationId;
  });
  const first = queue.run({ projectId: 'p1', operationId: 'first' });
  const rejection = assert.rejects(first, (error) => error === failure);
  const second = queue.run({ projectId: 'p2', operationId: 'second' });
  assert.equal(queue.run({ projectId: 'p2', operationId: 'second' }), second);
  assert.throws(() => queue.run({ projectId: 'p3', operationId: 'second' }), { code: 'SCREENPLAY_SCHEDULER_OPERATION_CONFLICT' });
  assert.equal(queue.queuedFor('p2'), true);
  release();
  await rejection;
  assert.equal(await second, 'second');
  assert.deepEqual(events, ['start:first', 'drained:first', 'start:second']);
  assert.equal(queue.queuedFor('p2'), false);
});
