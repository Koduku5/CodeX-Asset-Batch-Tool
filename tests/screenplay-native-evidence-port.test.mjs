import assert from 'node:assert/strict';
import test from 'node:test';
import { createScreenplayCodexTurnPorts } from '../src/server/screenplay-codex-turn-ports.mjs';
import { episodeEvidenceTransport } from '../src/server/screenplay-pipeline/episode-evidence-transport.mjs';
import { episodeCandidateOutputSchema, CURRENT_EPISODE_SCHEMA_VERSION } from '../src/server/screenplay-pipeline/episode-candidate-schema.mjs';

test('literal evidence restores only an exact unique source and never guesses across scenes', () => {
  const transport = episodeEvidenceTransport({ type: 'object', properties: { quote: { type: 'object',
    properties: { sceneIndex: { type: 'integer' }, text: { type: 'string' } } } } });
  const table = [{ id: 'Q1', sceneIndex: 1, text: '老张拿着车票。' }];
  assert.deepEqual(transport.restore({ quote: '老张拿着车票。', quoteTable: table }), { quote: { sceneIndex: 1, text: '老张拿着车票。' } });
  assert.deepEqual(transport.restore({ quote: 'Q1', quoteTable: table }), { quote: { sceneIndex: 1, text: '老张拿着车票。' } });
  for (const text of ['老张拿着车票', ' 老张拿着车票。', '老张拿著车票。', 'Q2', '医院的老张。']) {
    assert.throws(() => transport.restore({ quote: text, quoteTable: table }), { code: 'EPISODE_EVIDENCE_REFERENCE_INVALID' });
  }
  assert.deepEqual(transport.restore({ quote: table[0].text,
    quoteTable: [...table, { id: 'Q2', sceneIndex: 1, text: table[0].text }] }), { quote: { sceneIndex: 1, text: table[0].text } });
  assert.throws(() => transport.restore({ quote: table[0].text,
    quoteTable: [...table, { id: 'Q2', sceneIndex: 2, text: table[0].text }] }), { code: 'EPISODE_EVIDENCE_REFERENCE_INVALID' });
});

test('recovery of an unobserved native dispatch retains unknown outcome without sending a replacement', async () => {
  let starts = 0;
  const client = { readThread: async () => ({ thread: { id: 'parent', turns: [] } }),
    listThreads: async () => ({ data: [], nextCursor: null }),
    startTurn: async () => { starts++; assert.fail('cannot replace an unknown turn'); } };
  const ports = createScreenplayCodexTurnPorts({ workingDirectory: process.cwd(), withAppServerClient: op => op(client) });
  await assert.rejects(ports.runEpisodeSession({ projectId: 'p', reconcile: true,
    session: { parentThreadId: 'parent', answerTransportVersion: 3, pendingDispatch: true, turns: [], children: [] },
    tasks: [{ category: 'people', prompt: 'rules', outputSchema: { type: 'object', properties: {}, required: [] } }],
    prompt: 'parent', recordSession: async () => {}, recordInvocationIdentity: async () => {} }),
  { code: 'EPISODE_SESSION_OUTCOME_UNKNOWN', outcomeUnknown: true });
  assert.equal(starts, 0);
});

test('native children submit short evidence tables while the episode host receives restored domain answers', async () => {
  const sourceFingerprint = 'a'.repeat(64);
  const categories = ['people', 'scene_props', 'creatures', 'narrative'];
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
  assert.equal(response.session.answerTransportVersion, 3);
  assert.equal(response.results.length, 4);
  assert.ok(response.results.every(item => JSON.stringify(item.output) === JSON.stringify(raw.get(item.category))));
  assert.ok(captured.some(item => item.category === 'people'));
});

test('a derived revision parent reviews retained receipts without spawning their missing native children', async () => {
  const sourceFingerprint = 'a'.repeat(64), categories = ['people', 'scene_props', 'creatures', 'narrative'];
  const tasks = categories.map(category => ({ category, execute: category === 'people', prompt: `${category} rules`,
    outputSchema: episodeCandidateOutputSchema({ episodeIndex: 1, category, sourceFingerprint, version: CURRENT_EPISODE_SCHEMA_VERSION }) }));
  const answer = category => ({ episodeIndex: 1, category, sourceFingerprint,
    ...(category === 'narrative' ? { narrativeEvents: [] } : { entities: [] }) });
  let parent, child, observed;
  const client = {
    startThread: async () => ({ thread: { id: 'revision-parent' } }),
    startTurn: async input => {
      observed = JSON.parse(input.input[0].text.split('\n').at(-1));
      parent = { id: 'revision-parent', turns: [{ id: 'parent-turn', status: 'completed',
        items: [{ type: 'agentMessage', text: JSON.stringify({ accepted: categories, rework: [] }) }] }] };
      child = { id: 'people-child', parentThreadId: parent.id,
        source: { subAgent: { thread_spawn: { agent_path: '/root/people', depth: 1 } } },
        turns: [{ id: 'people-turn', status: 'completed', items: [{ type: 'agentMessage',
          text: JSON.stringify(episodeEvidenceTransport(tasks[0].outputSchema).project(answer('people'))) }] }] };
      return { turn: parent.turns[0] };
    },
    readThread: async id => ({ thread: id === parent.id ? parent : child }),
    listThreads: async () => ({ data: [{ id: child.id }], nextCursor: null }),
    subscribeNotifications: () => () => {}, interruptTurn: async () => assert.fail('completed revision must not be interrupted')
  };
  const ports = createScreenplayCodexTurnPorts({ workingDirectory: process.cwd(), withAppServerClient: op => op(client) });
  const result = await ports.runEpisodeSession({ projectId: 'revision', episodeIndex: 1, sourceFingerprint, episode: {}, tasks,
    prompt: 'parent rules', session: { parentThreadId: null, turns: [], children: [] },
    retainedResults: categories.slice(1).map(category => ({ category, output: answer(category),
      receipt: { threadId: `old-${category}`, turnId: 'old-turn', schemaId: 'v12' } })),
    candidateRepair: { reason: '两位老张', sourceContexts: [{ episodeIndex: 2, sceneIndex: 3, text: '他们不是同一人。' }] },
    recordSession: async () => {}, recordInvocationIdentity: async () => {} });
  assert.equal(result.parentError, null);
  assert.deepEqual(result.results.map(item => item.category), ['people']);
  assert.equal(observed.retainedResults.length, 3);
  assert.equal(observed.retainedResults[0].receipt.threadId, 'old-scene_props');
  assert.equal(observed.candidateRepair.sourceContexts[0].text, '他们不是同一人。');
});
