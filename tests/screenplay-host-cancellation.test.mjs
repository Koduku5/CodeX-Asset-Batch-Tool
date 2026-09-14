import test from 'node:test';
import assert from 'node:assert/strict';
import { createScreenplayCodexTurnPorts } from '../src/server/screenplay-codex-turn-ports.mjs';
import { cancellationIsPending } from '../src/server/screenplay-pipeline/cancellation-status.mjs';

test('restart cancellation resolves a dispatched group without a saved turn ID using only its exact thread', async () => {
  const client = { readThread: async threadId => ({ thread: { id: threadId, status: { type: 'idle' },
    turns: [{ id: 'actual-turn', status: 'interrupted', items: [] }] } }) };
  const ports = createScreenplayCodexTurnPorts({ workingDirectory: process.cwd(), withAppServerClient: operation => operation(client) });
  const episodeSessions = [{ episodeIndex: 1, requests: { 'people:0': { status: 'dispatched', threadId: 'saved-thread', turnId: null } } }];
  const interruptions = await ports.interruptProjectTurns({ projectId: 'project', episodeSessions });
  assert.deepEqual(interruptions, [{ status: 'terminal_reconciled', threadId: 'saved-thread', turnId: 'actual-turn', turnStatus: 'interrupted' }]);
  assert.equal(cancellationIsPending({ episodeSessions, interruptions }), false);
  assert.equal(cancellationIsPending({ episodeSessions, interruptions, retiredCalls: [{ kind: 'episode', key: '1', turns: [] }] }), false);
  assert.equal(cancellationIsPending({ episodeSessions, interruptions, retiredCalls: [{ kind: 'world', key: 'world', turns: [] }] }), true);
});

test('ambiguous dispatch stays pending; a persisted pre-dispatch request can be prevented', async () => {
  const client = { readThread: async threadId => ({ thread: { id: threadId, status: { type: 'idle' }, turns: [] } }) };
  const ports = createScreenplayCodexTurnPorts({ workingDirectory: process.cwd(), withAppServerClient: operation => operation(client) });
  const episodeSessions = [{ requests: { 'people:0': { status: 'dispatched', threadId: 'unknown-thread', turnId: null },
    'narrative:0': { status: 'prepared', threadId: 'prepared-thread', turnId: null } } }];
  const interruptions = await ports.interruptProjectTurns({ projectId: 'project', episodeSessions });
  assert.ok(interruptions.some(item => item.status === 'dispatch_outcome_unknown' && item.threadId === 'unknown-thread'));
  assert.ok(interruptions.some(item => item.status === 'dispatch_prevented' && item.threadId === 'prepared-thread'));
  assert.equal(cancellationIsPending({ episodeSessions, interruptions }), true);
});
