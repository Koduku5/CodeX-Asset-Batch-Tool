import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createScreenplayCodexTurnPorts } from '../src/server/screenplay-codex-turn-ports.mjs';
import { episodeEvidenceTransport, EPISODE_ANSWER_TRANSPORT_VERSION } from '../src/server/screenplay-pipeline/episode-evidence-transport.mjs';
import { episodeCandidateOutputSchema, CURRENT_EPISODE_SCHEMA_VERSION } from '../src/server/screenplay-pipeline/episode-candidate-schema.mjs';
import { episodeRepairOutputSchema } from '../src/server/screenplay-pipeline/episode-repair-sources.mjs';
import { extractEpisodeCandidates } from '../src/server/screenplay-pipeline/episode-candidate-extraction.mjs';
import { readEpisodeExtractionState } from '../src/server/screenplay-pipeline/episode-extraction-state.mjs';
import { prepareScreenplaySource } from '../src/server/screenplay-pipeline/source-document.mjs';

const categories = ['people', 'scene_props', 'creatures', 'narrative'];
const fingerprint = 'a'.repeat(64), quote = { sceneIndex: 1, text: '甲穿蓝衣，乙拿起信。' };
const entity = name => ({ name, category: 'characters', subjectKind: 'individual', aliases: [], identityFacts: [],
  relationships: [], retrievalHints: [], evidence: [quote], visualForms: [{ proposedName: name, scriptSetting: '',
    visualDescription: '', scriptSettingEvidence: [], evidence: [], occurrenceFacts: [quote] }] });
const answer = (category, sourceFingerprint = fingerprint) => ({ episodeIndex: 1, category, sourceFingerprint,
  ...(category === 'narrative' ? { narrativeEvents: [] } : { entities: category === 'people' ? [entity('甲'), entity('乙')] : [] }) });
const tasksFor = () => categories.map(category => ({ category, execute: true, prompt: `${category} 只使用剧本明确表达的内容。`,
  outputSchema: episodeCandidateOutputSchema({ episodeIndex: 1, category, sourceFingerprint: fingerprint, version: CURRENT_EPISODE_SCHEMA_VERSION }) }));
const messages = value => [{ type: 'agentMessage', text: JSON.stringify(value) }];

function nativeHarness(tasks, outputForTask, beforeStart = () => {}) {
  const threads = new Map();
  const state = { starts: 0, receiptAvailable: true, payload: null, parentReview: { accepted: categories, rework: [] } };
  const client = {
    startThread: async () => ({ thread: { id: 'parent' } }),
    startTurn: async input => {
      beforeStart(); state.starts++;
      state.payload = JSON.parse(input.input[0].text.split('\n').at(-1));
      threads.set('parent', { id: 'parent', turns: [{ id: 'parent-turn', status: 'completed',
        items: messages(state.parentReview) }] });
      for (const task of tasks.filter(item => item.execute !== false)) threads.set(task.category, {
        id: task.category, parentThreadId: 'parent',
        source: { subAgent: { thread_spawn: { agent_path: `/root/${task.category}`, depth: 1 } } },
        turns: [{ id: `${task.category}-turn`, status: 'completed', items: messages(outputForTask(task, state.payload)) }]
      });
      return { turn: threads.get('parent').turns[0] };
    },
    readThread: async id => {
      const thread = structuredClone(threads.get(id));
      if (id === 'parent' && !state.receiptAvailable) thread.turns[0].items = [];
      return { thread };
    },
    listThreads: async () => ({ data: [...threads.keys()].filter(id => id !== 'parent').map(id => ({ id })), nextCursor: null }),
    // Notifications only wake receipt observation; they never provide answers.
    subscribeNotifications: (_, notify) => { const timer = setInterval(() => notify({}), 1); return () => clearInterval(timer); },
    interruptTurn: async () => assert.fail('missing terminal receipt must settle the original turn without interruption'),
    resumeThread: async () => assert.fail('reconciliation must not resume or dispatch a replacement')
  };
  return { state, ports: createScreenplayCodexTurnPorts({ workingDirectory: process.cwd(), withAppServerClient: operation => operation(client) }) };
}

test('manual single-attempt authorization reaches the native parent alongside the current semantic limit', async () => {
  const tasks = tasksFor();
  const harness = nativeHarness(tasks, task => episodeEvidenceTransport({ schema: task.outputSchema,
    sourceFingerprint: fingerprint }).project(answer(task.category)));
  const result = await harness.ports.runEpisodeSession({ projectId: 'manual-once', episodeIndex: 1,
    sourceFingerprint: fingerprint, episode: {}, tasks, prompt: '父会话规则',
    manualRetry: true, semanticReworkRound: 3, semanticReworkLimit: 3,
    recordSession: async () => {}, recordInvocationIdentity: async () => {}, onChildResult: async () => {} });
  assert.equal(result.parentError, null);
  assert.equal(harness.state.starts, 1);
  assert.equal(harness.state.payload.semanticReworkRound, 3);
  assert.equal(harness.state.payload.semanticReworkLimit, 3);
  assert.match(harness.state.payload.retryAuthorization, /只授权重试一次/u);
});

test('native recovery applies the raw addition to its dispatch-frozen base after observed children replaced mutable answers', async () => {
  const tasks = tasksFor(), baseline = answer('people'), original = structuredClone(baseline);
  let journal, retained, persistedBeforeDispatch = false;
  const harness = nativeHarness(tasks, (task, payload) => {
    if (task.category !== 'people') return episodeEvidenceTransport(task.outputSchema).project(answer(task.category));
    const encoded = episodeEvidenceTransport(task.outputSchema).project({ ...baseline, entities: [entity('丙')] });
    return { baselineSha256: payload.tasks[0].correction.baselineSha256,
      replacements: [], removals: [], additions: encoded.entities, quoteTable: encoded.quoteTable };
  }, () => {
    assert.equal(journal.pendingDispatch, true);
    assert.deepEqual(journal.correctionBaselines.people, original);
    persistedBeforeDispatch = true;
  });
  harness.state.receiptAvailable = false;
  const invocation = { projectId: 'native-correction', episodeIndex: 1, sourceFingerprint: fingerprint,
    episode: {}, tasks, prompt: '父会话规则', correctionBaselines: [{ category: 'people', output: baseline }],
    recordSession: async value => { journal = structuredClone(value); }, recordInvocationIdentity: async () => {},
    onChildResult: async result => {
      assert.equal(result.error, undefined);
      if (result.category === 'people') retained = structuredClone(result.output);
    } };
  await assert.rejects(harness.ports.runEpisodeSession(invocation), { code: 'EPISODE_CHILD_OUTCOME_UNKNOWN', outcomeUnknown: true });
  assert.equal(persistedBeforeDispatch, true);
  assert.equal(journal.answerTransportVersion, EPISODE_ANSWER_TRANSPORT_VERSION);
  assert.deepEqual(retained.entities.map(item => item.name), ['甲', '乙', '丙']);
  assert.deepEqual(journal.correctionBaselines.people, original);
  harness.state.receiptAvailable = true;
  const recovered = await harness.ports.runEpisodeSession({ ...invocation, reconcile: true, session: journal,
    correctionBaselines: [{ category: 'people', output: retained }] });
  assert.equal(harness.state.starts, 1);
  assert.equal(recovered.parentError, null);
  assert.equal(recovered.session.turns[0].turnId, 'parent-turn');
  assert.deepEqual(recovered.results[0].output.entities.map(item => item.name), ['甲', '乙', '丙']);
  assert.deepEqual(recovered.session.correctionBaselines.people, original);
  assert.deepEqual(baseline, original);
  // Actual extraction already saved these children and marks them execute:false.
  const observedRecovery = await harness.ports.runEpisodeSession({ ...invocation, reconcile: true, session: recovered.session,
    tasks: tasks.map(task => ({ ...task, execute: false })),
    correctionBaselines: [{ category: 'people', output: retained }],
    retainedResults: categories.map(category => ({ category, output: category === 'people' ? retained : answer(category) })) });
  assert.deepEqual(observedRecovery.results, []);
  assert.equal(observedRecovery.parentError, null);
  assert.equal(harness.state.starts, 1);
});

test('candidate revisions keep full answers and source dispositions even when ordinary correction baselines are supplied', async () => {
  const tasks = tasksFor().map(task => ({ ...task, outputSchema: episodeRepairOutputSchema(task.outputSchema, []) }));
  let journal;
  const harness = nativeHarness(tasks, task => episodeEvidenceTransport(task.outputSchema)
    .project({ ...answer(task.category), sourceDispositions: [] }));
  const result = await harness.ports.runEpisodeSession({ projectId: 'candidate-revision', episodeIndex: 1, sourceFingerprint: fingerprint,
    episode: {}, tasks, prompt: '父会话规则', correctionBaselines: [{ category: 'people', output: answer('people') }],
    candidateRepair: { repairId: 'repair-one', reason: '跨集反证', sourceContexts: [{ episodeIndex: 2, sceneIndex: 1, text: '两人并非同一人。' }] },
    recordSession: async value => { journal = value; }, recordInvocationIdentity: async () => {} });
  assert.equal(result.parentError, null);
  assert.deepEqual(journal.correctionBaselines, {});
  assert.ok(harness.state.payload.tasks.every(task => task.correction === undefined
    && task.outputSchema.required.includes('sourceDispositions')));
  assert.equal(harness.state.payload.candidateRepair.sourceContexts[0].text, '两人并非同一人。');
  assert.ok(result.results.every(item => !item.error && Array.isArray(item.output.sourceDispositions)));
});

test('a structurally failed correction keeps the last valid answer as next correction baseline after checkpoint removal', async t => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'ka-correction-retry-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const prepared = await prepareScreenplaySource({ projectId: 'correction-retry', filename: 'one.txt',
    buffer: Buffer.from('第1集\n1-1 日 内 房间\n甲穿蓝衣，乙拿起信。'), createdAt: '2026-09-10T00:00:00.000Z', extractDocxText: async () => '' });
  const document = { ...prepared.document, phase: 'frozen' };
  let round = 0, retained;
  const result = await extractEpisodeCandidates({ projectRoot, projectId: 'correction-retry', document, episodeIndex: 1,
    operationId: 'correction-retry', runEpisodeSession: async input => {
      round++;
      const session = structuredClone(input.session);
      session.parentThreadId ??= 'parent';
      session.turns.push({ threadId: 'parent', turnId: `parent-${round}`, status: 'completed' });
      await input.recordSession(session);
      if (round === 1) assert.deepEqual(input.correctionBaselines, []);
      if (round === 3) {
        const stored = await readEpisodeExtractionState(projectRoot, 1, document);
        assert.equal(stored.categories[0].checkpoint, null);
        assert.equal(stored.categories[0].executionFailures, 1);
        assert.deepEqual(input.correctionBaselines.find(item => item.category === 'people').output, retained);
      }
      const results = [];
      for (const task of input.tasks.filter(item => item.execute)) {
        const response = { category: task.category, threadId: task.category, turnId: `${task.category}-${round}`, toolCalls: [],
          output: answer(task.category, document.sourceFingerprint) };
        if (round === 2 && task.category === 'people') response.output = { invalid: true };
        if (round === 1 && task.category === 'people') retained = structuredClone(response.output);
        await input.onChildResult(response); results.push(response);
      }
      return { session, results, parentError: null, review: round === 1
        ? { accepted: categories.slice(1), rework: [{ category: 'people', instruction: '核对人物来源。' }] }
        : { accepted: categories, rework: [] } };
    } });
  assert.equal(result.status, 'succeeded');
  assert.equal(round, 3);
  const stored = await readEpisodeExtractionState(projectRoot, 1, document);
  assert.equal(stored.semanticReworkRounds, 1);
  assert.equal(stored.categories[0].executionFailures, 1);
  assert.deepEqual(stored.categories.map(entry => entry.attempts.length), [3, 1, 1, 1]);
});

test('native parent may reopen a retained accepted answer only with a concrete reconsideration reason', async () => {
  const tasks = tasksFor().map(task => ({ ...task, execute: false })), prompt = '父会话规则';
  const sha = text => createHash('sha256').update(text, 'utf8').digest('hex');
  const ruleFingerprints = { parent: sha(prompt), tasks: Object.fromEntries(tasks.map(task => [task.category, sha(task.prompt)])) };
  const sourceSpan = { startByte: 0, endByte: Buffer.byteLength(quote.text, 'utf8') };
  const episode = { text: quote.text, sourceSpan, scenes: [{ sceneIndex: 1, sourceSpan }] };
  for (const reconsiderationReason of ['', '此前漏审了信件持有者，当前引用明确是乙拿起信。']) {
    const harness = nativeHarness(tasks, () => assert.fail('retained categories must not execute again'));
    harness.state.parentReview = { accepted: categories.slice(1), rework: [{ category: 'people', instruction: '核对信件持有者。',
      ruleBasis: '只使用剧本明确表达的内容。', evidence: [quote], reconsiderationReason }] };
    const result = await harness.ports.runEpisodeSession({ projectId: 'accepted-reconsideration', episodeIndex: 1,
      sourceFingerprint: fingerprint, episode, tasks, prompt,
      retainedResults: categories.map(category => ({ category, output: answer(category) })),
      acceptedResults: categories.map(category => ({ category, outputSha256: sha(JSON.stringify(answer(category))), ruleFingerprints })),
      recordSession: async () => {}, recordInvocationIdentity: async () => {} });
    assert.equal(harness.state.starts, 1);
    assert.deepEqual(result.results, []);
    assert.deepEqual(result.session.children, []);
    if (!reconsiderationReason) {
      assert.equal(result.review, null);
      assert.equal(result.parentError.code, 'EPISODE_PARENT_REVIEW_INVALID');
    } else {
      assert.equal(result.parentError, null);
      assert.equal(result.review.rework[0].reconsiderationReason, reconsiderationReason);
    }
  }
});
