import assert from 'node:assert/strict';
import test from 'node:test';
import { runAppServerStructuredTurn } from '../src/server/screenplay-pipeline/app-server-structured-turn.mjs';

test('stream timing is recorded separately from durable snapshot text and filters exact turn', async () => {
  let notify;
  const progress = [];
  const client = {
    startThread: async () => ({ thread: { id: 'stream-thread' } }),
    subscribeNotifications: (_filter, listener) => { notify = listener; return () => {}; },
    startTurn: async () => {
      notify({ method: 'item/agentMessage/delta', params: { threadId: 'other-thread', turnId: 'turn', delta: 'not ours' } });
      notify({ method: 'item/agentMessage/delta', params: { threadId: 'stream-thread', turnId: 'other-turn', delta: 'not this turn' } });
      notify({ method: 'item/agentMessage/delta', params: { threadId: 'stream-thread', turnId: 'turn', delta: '{"x":' } });
      return { turn: { id: 'turn' } };
    },
    readThread: async () => ({ thread: { id: 'stream-thread', status: { type: 'idle' }, turns: [{ id: 'turn', status: 'completed',
      items: [{ type: 'agentMessage', phase: 'final_answer', text: '{"x":1}' }] }] } })
  };
  const result = await runAppServerStructuredTurn({ client, activeTurn: { controller: new AbortController() }, cwd: process.cwd(),
    runtime: { model: 'configured' }, prompt: 'test', taskData: {}, recordProgress: value => progress.push(value),
    outputSchema: { type: 'object', additionalProperties: false, required: ['x'], properties: { x: { type: 'integer' } } } });
  assert.deepEqual(result.output, { x: 1 });
  assert.equal(progress[0].streamedOutputChars, 5);
  assert.equal(progress[0].observedOutputChars, 7, 'snapshot and deltas are not added twice');
  assert.ok(progress[0].firstStreamOutputAt);
  assert.ok(progress[0].lastStreamOutputAt);
});
