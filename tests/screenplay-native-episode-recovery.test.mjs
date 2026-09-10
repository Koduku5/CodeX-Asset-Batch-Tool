import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareScreenplaySource } from '../src/server/screenplay-pipeline/source-document.mjs';
import { extractEpisodeCandidates } from '../src/server/screenplay-pipeline/episode-candidate-extraction.mjs';
import { readEpisodeCandidateResult } from '../src/server/screenplay-pipeline/episode-candidate-store.mjs';
import { createEpisodeExtractionState, readEpisodeExtractionState, writeEpisodeExtractionState, transitionEpisodeDisposition } from '../src/server/screenplay-pipeline/episode-extraction-state.mjs';
import { CURRENT_EPISODE_SCHEMA_VERSION } from '../src/server/screenplay-pipeline/episode-candidate-schema.mjs';

// Execution/persistence contract only. Actual extraction quality is checked in the APP.
const fixture = async t => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'ka-native-episode-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const { document } = await prepareScreenplaySource({ projectId: 'native-one', filename: 'one.txt',
    buffer: Buffer.from('第1集\n1-1 日 内 房间\n小明穿蓝衣，推开门。'), createdAt: '2026-09-09T00:00:00.000Z', extractDocxText: async () => '' });
  return { projectRoot, document: { ...document, phase: 'frozen' }, projectId: 'native-one', episodeIndex: 1, operationId: 'native-one' };
};
const taskOutput = (input, category) => ({ episodeIndex: input.episodeIndex, category,
  sourceFingerprint: input.sourceFingerprint, ...(category === 'narrative' ? { narrativeEvents: [] } : { entities: [] }) });
const nativeSession = ({ failCategory = null, unknownAfterChildren = false, invalidEvidence = false, replayChildTurns = false } = {}) => {
  let round = 0;
  const executed = [];
  const retained = new Map();
  return { executed, run: async input => {
    round++;
    const session = structuredClone(input.session);
    session.parentThreadId ??= 'native-parent';
    session.turns.push({ threadId: session.parentThreadId, turnId: 'parent-' + round, status: 'completed' });
    await input.recordSession(session);
    for (const task of input.tasks.filter(task => task.execute)) {
      executed.push(task.category);
      const identity = { threadId: 'native-' + task.category, turnId: task.category + '-' + (replayChildTurns ? 1 : round) };
      await input.recordInvocationIdentity(identity);
      const response = { ...identity, category: task.category, output: taskOutput(input, task.category), toolCalls: [],
        ...(task.category === failCategory ? { error: { code: 'MODEL_UNAVAILABLE', message: 'model temporarily unavailable' } } : {}) };
      if (invalidEvidence && task.category === 'people') response.output.entities = [{ name: '小明', category: 'characters', subjectKind: 'individual',
        aliases: [], identityFacts: [], relationships: [], retrievalHints: [], evidence: [], visualForms: [{ proposedName: '小明', scriptSetting: '', evidence: [],
          visualDescription: '', scriptSettingEvidence: [],
          occurrenceFacts: [{ sceneIndex: 1, text: '小明穿红衣。' }] }] }];
      retained.set(task.category, response);
      await input.onChildResult(response);
    }
    if (unknownAfterChildren && round === 1) throw Object.assign(new Error('connection lost after child completion'), { outcomeUnknown: true });
    return { session, results: [...retained.values()], review: { accepted: input.tasks.map(task => task.category), rework: [] }, parentError: null };
  } };
};

test('one parent retains each completed child before parent reconciliation and then publishes four complete checkpoints', async t => {
  const args = await fixture(t);
  const adapter = nativeSession({ unknownAfterChildren: true });
  const first = await extractEpisodeCandidates({ ...args, runEpisodeSession: adapter.run });
  assert.equal(first.status, 'reconciling_outcome');
  assert.deepEqual(first.categories.map(task => task.status), ['succeeded', 'succeeded', 'succeeded', 'succeeded']);
  assert.equal(await readEpisodeCandidateResult(args.projectRoot, 1, args.document), null);
  const recovered = await extractEpisodeCandidates({ ...args, recoverOnly: true, runEpisodeSession: async input => {
    assert.equal(input.reconcile, true);
    assert.equal(input.session.parentThreadId, 'native-parent');
    assert.ok(input.tasks.every(task => task.execute === false));
    return adapter.run(input);
  } });
  assert.equal(recovered.status, 'succeeded');
  assert.deepEqual(recovered.checkpoints.map(checkpoint => checkpoint.category), ['people', 'scene_props', 'creatures', 'narrative']);
  assert.deepEqual(adapter.executed, ['people', 'scene_props', 'creatures', 'narrative']);
  assert.equal((await readEpisodeExtractionState(args.projectRoot, 1, args.document)).status, 'succeeded');
});

test('only the failed native group receives the initial attempt plus five retries and incomplete episodes remain unpublished', async t => {
  const args = await fixture(t);
  const adapter = nativeSession({ failCategory: 'scene_props' });
  const result = await extractEpisodeCandidates({ ...args, runEpisodeSession: adapter.run });
  assert.equal(result.status, 'waiting_user_disposition');
  assert.equal(result.semanticReworkRounds, 0);
  assert.equal(result.lastFailure.code, 'MODEL_UNAVAILABLE');
  assert.deepEqual(adapter.executed, ['people', 'scene_props', 'creatures', 'narrative',
    'scene_props', 'scene_props', 'scene_props', 'scene_props', 'scene_props']);
  assert.deepEqual(result.categories.map(task => task.status), ['succeeded', 'exhausted', 'succeeded', 'succeeded']);
  assert.equal(await readEpisodeCandidateResult(args.projectRoot, 1, args.document), null);
});

test('unlocatable screenplay evidence consumes two directed semantic reworks, independently of execution retries', async t => {
  const args = await fixture(t);
  const adapter = nativeSession({ invalidEvidence: true });
  const result = await extractEpisodeCandidates({ ...args, runEpisodeSession: adapter.run });
  assert.equal(result.status, 'waiting_user_disposition');
  assert.equal(result.semanticReworkRounds, 2);
  assert.equal(result.categories[0].executionFailures, 0);
  assert.deepEqual(adapter.executed, ['people', 'scene_props', 'creatures', 'narrative', 'people', 'people']);
  assert.equal(await readEpisodeCandidateResult(args.projectRoot, 1, args.document), null);
});

test('an interruption after immutable publication repairs the episode journal without running another parent', async t => {
  const args = await fixture(t);
  const adapter = nativeSession();
  await assert.rejects(() => extractEpisodeCandidates({ ...args, runEpisodeSession: adapter.run,
    commit: async operation => {
      const result = await operation();
      if (result.status === 'succeeded' && !result.categories) throw new Error('after publication');
      return result;
    }
  }), /after publication/);
  await extractEpisodeCandidates({ ...args, runEpisodeSession: () => assert.fail('published results must be reused') });
  assert.equal((await readEpisodeExtractionState(args.projectRoot, 1, args.document)).status, 'succeeded');
});

test('each manual continue grants one semantic retry, retains successes and never erases history', async t => {
  const args = await fixture(t);
  const adapter = nativeSession({ invalidEvidence: true });
  let stopped = await extractEpisodeCandidates({ ...args, runEpisodeSession: adapter.run });
  const preserved = structuredClone(stopped.categories.slice(1));
  for (const operationId of ['semantic-continue-one', 'semantic-continue-two']) {
    const previous = stopped.categories[0].attempts.length;
    const continued = transitionEpisodeDisposition(stopped, { operationId, disposition: 'retry' });
    await writeEpisodeExtractionState(args.projectRoot, continued, args.document);
    stopped = await extractEpisodeCandidates({ ...args, recoverOnly: true, runEpisodeSession: adapter.run });
    assert.equal(stopped.status, 'waiting_user_disposition');
    assert.equal(stopped.categories[0].attempts.length, previous + 1);
    assertRetainedCategories(stopped.categories.slice(1), preserved);
    assert.deepEqual(transitionEpisodeDisposition(structuredClone(stopped), { operationId, disposition: 'retry' }), stopped);
  }
  const history = structuredClone(stopped.categories[0].attempts);
  await writeEpisodeExtractionState(args.projectRoot,
    transitionEpisodeDisposition(stopped, { operationId: 'semantic-fixed', disposition: 'retry' }), args.document);
  const result = await extractEpisodeCandidates({ ...args, recoverOnly: true, runEpisodeSession: async input => {
    assert.equal(input.semanticReworkLimit, 5);
    assert.equal(input.semanticReworkRound, 5);
    // A new turn of the existing native child succeeds after its input is corrected.
    const response = { category: 'people', threadId: 'native-people', turnId: 'people-fixed',
      output: taskOutput(input, 'people'), toolCalls: [] };
    await input.onChildResult(response);
    return { results: [response], review: { accepted: ['people'], rework: [] }, parentError: null };
  } });
  assert.equal(result.status, 'succeeded');
  const recovered = await readEpisodeExtractionState(args.projectRoot, 1, args.document);
  assert.deepEqual(recovered.categories[0].attempts.slice(0, -1), history);
  assertRetainedCategories(recovered.categories.slice(1), preserved);
});

test('continue grants exactly one more attempt to failed work and replay cannot grant a second budget', async t => {
  const args = await fixture(t);
  const adapter = nativeSession({ failCategory: 'scene_props' });
  const stopped = await extractEpisodeCandidates({ ...args, runEpisodeSession: adapter.run });
  const continued = transitionEpisodeDisposition(stopped, { operationId: 'continue-one', disposition: 'retry' });
  await writeEpisodeExtractionState(args.projectRoot, continued, args.document);
  const again = await extractEpisodeCandidates({ ...args, recoverOnly: true, runEpisodeSession: adapter.run });
  assert.equal(again.status, 'waiting_user_disposition');
  assert.equal(adapter.executed.filter(category => category === 'scene_props').length, 7);
  assert.equal(adapter.executed.filter(category => category === 'people').length, 1);
  const replay = transitionEpisodeDisposition(again, { operationId: 'continue-one', disposition: 'retry' });
  assert.deepEqual(replay, again);
  assert.equal(replay.categories.find(category => category.category === 'people').failureLimit, 6);
});

test('replaying a child result after its running attempt was persisted settles that exact attempt', async t => {
  const args = await fixture(t);
  const pending = createEpisodeExtractionState({ ...args, schemaVersion: CURRENT_EPISODE_SCHEMA_VERSION });
  const narrative = pending.categories.find(entry => entry.category === 'narrative');
  narrative.status = 'running';
  narrative.attempts.push({ attempt: 1, threadId: 'native-narrative', turnId: 'narrative-1', status: 'running', failure: null });
  await writeEpisodeExtractionState(args.projectRoot, pending, args.document);
  const adapter = nativeSession({ replayChildTurns: true });
  const result = await extractEpisodeCandidates({ ...args, recoverOnly: true, runEpisodeSession: adapter.run });
  assert.equal(result.status, 'succeeded', 'resume must finish the persisted child attempt instead of adding its identity twice');
  const recovered = await readEpisodeExtractionState(args.projectRoot, 1, args.document);
  assert.equal(recovered.parentFailures, 0, 'a repeated receipt must not exhaust the parent retry budget');
  assert.deepEqual(recovered.categories.find(entry => entry.category === 'narrative').attempts, [
    { attempt: 1, threadId: 'native-narrative', turnId: 'narrative-1', status: 'succeeded', failure: null },
  ]);
});

test('a manual execution retry that reveals a semantic error stops after that one attempt and remains retryable', async t => {
  const args = await fixture(t);
  const failed = await extractEpisodeCandidates({ ...args, runEpisodeSession: nativeSession({ failCategory: 'people' }).run });
  await writeEpisodeExtractionState(args.projectRoot,
    transitionEpisodeDisposition(failed, { operationId: 'retry-execution-once', disposition: 'retry' }), args.document);
  let calls = 0;
  const run = async input => {
    calls++;
    const response = { category: 'people', threadId: 'native-people', turnId: `semantic-${calls}`,
      output: { ...taskOutput(input, 'people'), entities: [{ name: '小明', category: 'characters', subjectKind: 'individual',
        aliases: [], identityFacts: [], relationships: [], evidence: [], visualForms: [{ proposedName: '小明', scriptSetting: '', evidence: [],
          visualDescription: '', scriptSettingEvidence: [], occurrenceFacts: [{ sceneIndex: 1, text: '原文没有这句话。' }] }] }] }, toolCalls: [] };
    await input.onChildResult(response);
    return { results: [response], review: { accepted: [], rework: [] }, parentError: null };
  };
  const first = await extractEpisodeCandidates({ ...args, recoverOnly: true, runEpisodeSession: run });
  assert.equal(calls, 1);
  assert.equal(first.status, 'waiting_user_disposition');
  await writeEpisodeExtractionState(args.projectRoot,
    transitionEpisodeDisposition(first, { operationId: 'retry-semantic-once', disposition: 'retry' }), args.document);
  const second = await extractEpisodeCandidates({ ...args, recoverOnly: true, runEpisodeSession: run });
  assert.equal(calls, 2);
  assert.equal(second.status, 'waiting_user_disposition');
});

// The architecture records each renewed parent review separately. Candidate
// data, source receipts and consumed budgets must remain identical.
function assertRetainedCategories(actual, expected) {
  const withoutReview = entries => entries.map(({ parentAcceptance, ...entry }) => entry);
  assert.deepEqual(withoutReview(actual), withoutReview(expected));
}
