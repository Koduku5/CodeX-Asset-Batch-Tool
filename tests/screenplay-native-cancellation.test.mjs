import test from 'node:test';
import assert from 'node:assert/strict';
import { createScreenplayCodexTurnPorts } from '../src/server/screenplay-codex-turn-ports.mjs';
import { interruptionIsValid, mergeCancelInterruptions } from '../src/server/screenplay-pipeline/run-control-state.mjs';
import { cancellationIsPending } from '../src/server/screenplay-pipeline/cancellation-status.mjs';
import { analysisCurrentBatch } from '../src/ui/features/workbench/production-pipeline-presentation.mjs';
import { deriveScreenplayTaskControl } from '../src/ui/features/workbench/screenplay-task-control.mjs';
import { interruptNativeEpisodeFamily } from '../src/server/screenplay-pipeline/native-episode-session.mjs';

test('active interrupted projections require an interrupt and a subsequent inactive observation', async () => {
  const threads = new Map(['parent', 'child'].map(id => [id, { id, status: { type: 'active' },
    turns: [{ id: `${id}-old`, status: 'interrupted' }, { id: `${id}-current`, status: 'interrupted' }] }]));
  const calls = [];
  const client = {
    readThread: async id => ({ thread: structuredClone(threads.get(id)) }),
    listThreads: async () => ({ data: [{ id: 'child' }], nextCursor: null }),
    interruptTurn: async (id, turnId) => { calls.push([id, turnId]); threads.get(id).status.type = 'idle'; }
  };
  const result = await interruptNativeEpisodeFamily(client, 'parent');
  assert.deepEqual(calls, [['parent', 'parent-current'], ['child', 'child-current']]);
  assert.ok(result.every(value => value.status === 'terminal_reconciled'));
});

test('cancellation discovers persisted native children after the local active-call registry has gone away', async () => {
  const threads = new Map(['parent', 'people', 'scene_props', 'creatures', 'narrative'].map(id => [id,
    { id, turns: [{ id: `${id}-turn`, status: id === 'people' ? 'completed' : 'inProgress' }] }]));
  const interrupted = [];
  const client = {
    readThread: async id => ({ thread: structuredClone(threads.get(id)) }),
    listThreads: async ({ ancestorThreadId }) => ({ data: ancestorThreadId === 'parent'
      ? [...threads.keys()].filter(id => id !== 'parent').map(id => ({ id })) : [], nextCursor: null }),
    interruptTurn: async (id, turnId) => { interrupted.push(id); threads.get(id).turns.find(turn => turn.id === turnId).status = 'interrupted'; }
  };
  const ports = createScreenplayCodexTurnPorts({ workingDirectory: process.cwd(), readRuntimeConfig: async () => ({}),
    withAppServerClient: operation => operation(client) });
  const episodeSessions = [{ parentThreadId: 'parent', turns: [{ turnId: 'parent-turn' }], pendingDispatch: false }];
  const results = await ports.interruptProjectTurns({ projectId: 'one', episodeSessions });
  assert.equal(results.length, 5);
  assert.ok(results.every(interruptionIsValid));
  assert.ok(results.every(result => result.status === 'terminal_reconciled'));
  assert.equal(results.find(result => result.threadId === 'people').turnStatus, 'completed');
  assert.ok(interrupted.includes('parent') && interrupted.includes('scene_props'));
  assert.equal(interrupted.filter(id => id === 'parent').length, 1, 'a stale pre-interrupt snapshot cannot cause a second parent interrupt');
  assert.equal(cancellationIsPending({ interruptions: results, episodeSessions }), false);
});

test('unknown native dispatch remains cancellable and does not report completion until the existing parent is reconciled', async () => {
  let observed = false;
  const client = { readThread: async () => ({ thread: { id: 'parent', turns: observed ? [{ id: 'late-turn', status: 'interrupted' }] : [] } }),
    listThreads: async () => ({ data: [], nextCursor: null }) };
  const ports = createScreenplayCodexTurnPorts({ workingDirectory: process.cwd(), readRuntimeConfig: async () => ({}), withAppServerClient: operation => operation(client) });
  const episodeSessions = [{ parentThreadId: 'parent', turns: [], pendingDispatch: true }];
  const first = await ports.interruptProjectTurns({ projectId: 'one', episodeSessions });
  assert.deepEqual(first, [{ status: 'dispatch_outcome_unknown', threadId: 'parent', turnId: null }]);
  assert.ok(first.every(interruptionIsValid));
  assert.equal(cancellationIsPending({ interruptions: first, episodeSessions }), true);
  const run = { lifecycle: 'cancelled', cancellationPending: true, activeCalls: [] };
  assert.equal(analysisCurrentBatch({ run }).label, '正在取消分析');
  assert.equal(deriveScreenplayTaskControl({ run }).canCancel, true);
  assert.equal(deriveScreenplayTaskControl({ run }).canStart, false);
  observed = true;
  const second = await ports.interruptProjectTurns({ projectId: 'one', episodeSessions, previousInterruptions: first });
  const reconciled = mergeCancelInterruptions(first, second);
  assert.equal(cancellationIsPending({ interruptions: reconciled, episodeSessions }), false);
});

test('an unavailable App Server cannot turn an unobserved native parent into a completed cancellation', async () => {
  const ports = createScreenplayCodexTurnPorts({ workingDirectory: process.cwd(), readRuntimeConfig: async () => ({}),
    withAppServerClient: async () => { throw new Error('connection lost'); } });
  const episodeSessions = [{ parentThreadId: 'parent', turns: [], pendingDispatch: true }];
  const results = await ports.interruptProjectTurns({ projectId: 'one', episodeSessions });
  assert.ok(results.every(interruptionIsValid));
  assert.equal(cancellationIsPending({ interruptions: results, episodeSessions }), true);
});
