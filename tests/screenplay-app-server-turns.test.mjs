import test from 'node:test';
import assert from 'node:assert/strict';
import { createScreenplayCodexTurnPorts } from '../src/server/screenplay-codex-turn-ports.mjs';

test('an identity packet runs through App Server with exact identity and complete input', async () => {
  const calls = [];
  const recorded = [];
  const client = {
    startThread: async options => { calls.push({ method: 'thread/start', options }); return { thread: { id: 'packet-parent' } }; },
    startTurn: async options => { calls.push({ method: 'turn/start', options }); return { turn: { id: 'packet-turn', status: 'inProgress' } }; },
    readThread: async id => ({ thread: { id, turns: [{ id: 'packet-turn', status: 'completed', items: [
      { type: 'agentMessage', phase: 'final_answer', text: '{"operations":[]}' }
    ] }] } }),
    subscribeNotifications: () => () => {},
    interruptTurn: () => assert.fail('a completed turn cannot be interrupted')
  };
  const ports = createScreenplayCodexTurnPorts({ workingDirectory: process.cwd(),
    withAppServerClient: operation => operation(client),
    readRuntimeConfig: async () => ({ model: 'configured-model', reasoningEffort: 'high' }) });
  const original = '完整原文'.repeat(20000);
  const output = await ports.runIdentityTurn({ prompt: 'editable identity instruction', texts: { original },
    outputSchema: { type: 'object', properties: { operations: { type: 'array', items: { type: 'string' } } }, required: ['operations'], additionalProperties: false }
  }, { projectId: 'project', recordInvocationIdentity: identity => recorded.push(identity) });
  assert.deepEqual(output, { operations: [] });
  assert.deepEqual(recorded, [{ threadId: 'packet-parent', turnId: 'packet-turn' }]);
  assert.equal(calls[0].options.model, 'configured-model');
  assert.equal(calls[0].options.config.agents.enabled, false);
  assert.equal(calls[1].options.effort, 'high');
  assert.ok(calls[1].options.input[0].text.includes(original), 'no local 64 KB truncation or skip');
  assert.ok(calls[1].options.outputSchema);
});
