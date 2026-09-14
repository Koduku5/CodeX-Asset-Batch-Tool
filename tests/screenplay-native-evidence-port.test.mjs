import assert from 'node:assert/strict';
import test from 'node:test';
import { createScreenplayCodexTurnPorts } from '../src/server/screenplay-codex-turn-ports.mjs';
import { episodeEvidenceTransport } from '../src/server/screenplay-pipeline/episode-evidence-transport.mjs';
import { episodeCandidateOutputSchema, CURRENT_EPISODE_SCHEMA_VERSION } from '../src/server/screenplay-pipeline/episode-candidate-schema.mjs';

test('recovery of an unobserved native dispatch retains unknown outcome without sending a replacement', async () => {
  let starts = 0;
  const client = { readThread: async () => ({ thread: { id: 'parent', turns: [] } }),
    listThreads: async () => ({ data: [], nextCursor: null }),
    startTurn: async () => { starts++; assert.fail('cannot replace an unknown turn'); } };
  const ports = createScreenplayCodexTurnPorts({ workingDirectory: process.cwd(), withAppServerClient: op => op(client) });
  await assert.rejects(ports.runEpisodeSession({ projectId: 'p', reconcile: true,
    session: { parentThreadId: 'parent', answerTransportVersion: 1, pendingDispatch: true, turns: [], children: [] },
    tasks: [{ category: 'people', prompt: 'rules', outputSchema: { type: 'object', properties: {}, required: [] } }],
    prompt: 'parent', recordSession: async () => {}, recordInvocationIdentity: async () => {} }),
  { code: 'EPISODE_SESSION_OUTCOME_UNKNOWN', outcomeUnknown: true });
  assert.equal(starts, 0);
});

test('native children submit short evidence tables while the episode host receives restored domain answers', async () => {
  const sourceFingerprint = 'a'.repeat(64);
  const categories = ['people', 'scenes', 'props', 'creatures', 'narrative'];
  const tasks = categories.map(category => ({ category, execute: true, prompt: `${category} rules`,
    outputSchema: episodeCandidateOutputSchema({ episodeIndex: 1, category, sourceFingerprint, version: CURRENT_EPISODE_SCHEMA_VERSION }) }));
  const raw = new Map(tasks.map(task => [task.category, { episodeIndex: 1, category: task.category, sourceFingerprint,
    ...(task.category === 'narrative' ? { narrativeEvents: [] } : { entities: [] }) }]));
  const threads = new Map(); let childReads = 0, observedPayload;
  const messages = text => [{ type: 'agentMessage', text: JSON.stringify(text) }];
  const client = {
    startThread: async () => ({ thread: { id: 'parent' } }),
    startTurn: async input => {
      observedPayload = JSON.parse(input.input[0].text.split('\n').at(-1));
      threads.set('parent', { id: 'parent', turns: [{ id: 'parent-turn', status: 'completed',
        items: messages({ accepted: categories, rework: [] }) }] });
      for (const task of tasks) threads.set(task.category, { id: task.category, parentThreadId: 'parent',
        source: { subAgent: { thread_spawn: { agent_path: `/root/${task.category}`, depth: 1 } } },
        turns: [{ id: `${task.category}-turn`, status: 'completed',
          items: messages(episodeEvidenceTransport(task.outputSchema).project(raw.get(task.category))) }] });
      return { turn: threads.get('parent').turns[0] };
    },
    readThread: async id => {
      const thread = structuredClone(threads.get(id));
      // The first read sees terminal status before the persisted child answer.
      if (id === 'people' && childReads++ === 0) thread.turns[0].items = [];
      return { thread };
    },
    listThreads: async () => ({ data: categories.map(id => ({ id })), nextCursor: null }),
    subscribeNotifications: () => () => {}, interruptTurn: async () => assert.fail('must await the original answer')
  };
  const ports = createScreenplayCodexTurnPorts({ workingDirectory: process.cwd(), withAppServerClient: op => op(client) });
  const captured = [];
  const response = await ports.runEpisodeSession({ projectId: 'p', episodeIndex: 1, sourceFingerprint,
    episode: {}, tasks, prompt: 'parent rules', recordSession: async () => {}, recordInvocationIdentity: async () => {},
    onChildResult: async item => { assert.equal(item.error, undefined); captured.push(item); } });
  assert.ok(observedPayload.tasks.every(task => task.outputSchema.required.includes('quoteTable')));
  assert.equal(response.session.answerTransportVersion, 1);
  assert.equal(response.results.length, 4);
  assert.ok(response.results.every(item => JSON.stringify(item.output) === JSON.stringify(raw.get(item.category))));
  assert.ok(captured.some(item => item.category === 'people'));
});
