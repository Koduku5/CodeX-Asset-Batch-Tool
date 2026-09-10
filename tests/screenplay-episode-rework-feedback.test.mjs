import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareScreenplaySource } from '../src/server/screenplay-pipeline/source-document.mjs';
import { extractEpisodeCandidates } from '../src/server/screenplay-pipeline/episode-candidate-extraction.mjs';
import { readEpisodeExtractionState, transitionEpisodeDisposition } from '../src/server/screenplay-pipeline/episode-extraction-state.mjs';
import { readEpisodeCandidateResult } from '../src/server/screenplay-pipeline/episode-candidate-store.mjs';
import { jsonSha256 } from '../src/server/screenplay-pipeline/episode-candidate-schema.mjs';

const requestedCorrection = '补入第二次推门进入房间的出场原文；保留其余实体。';
const fixture = async t => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'ka-rework-feedback-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const { document } = await prepareScreenplaySource({ projectId: 'feedback', filename: 'one.txt',
    buffer: Buffer.from('第1集\n1-1 日 内 房间\n小明推开门。\n小明再次推开门。'),
    createdAt: '2026-09-10T00:00:00.000Z', extractDocxText: async () => '' });
  return { projectRoot, document: { ...document, phase: 'frozen' }, episodeIndex: 1, operationId: 'feedback' };
};

// Reproduce the host/parent collision observed in the manual 60-episode run.
// This checks instruction delivery and budgets, not model semantic quality.
const session = ({ kind, alwaysInvalid = false }) => {
  let round = 0;
  const dispatched = [];
  return { dispatched, run: async input => {
    round++;
    await input.recordSession({ ...input.session, parentThreadId: 'parent' });
    const results = [];
    for (const task of input.tasks.filter(task => task.execute)) {
      dispatched.push({ category: task.category, instruction: task.instruction });
      const invalid = task.category === 'scene_props'
        && (alwaysInvalid || !task.instruction?.includes(requestedCorrection));
      const response = { category: task.category, threadId: task.category, turnId: `turn-${round}`, toolCalls: [],
        output: { episodeIndex: 1, category: task.category, sourceFingerprint: input.sourceFingerprint,
          ...(task.category === 'narrative' ? { narrativeEvents: [] } : { entities: [] }) } };
      if (invalid && kind === 'boundary') response.error = { code: 'EPISODE_AGENT_OUTPUT_INVALID', message: '必须返回完整 JSON 答卷' };
      if (invalid && kind === 'semantic') response.output.entities = [{ name: '房间', category: 'scenes',
        aliases: [], retrievalHints: [], evidence: [], visualForms: [{ proposedName: '房间', scriptSetting: '不存在的设定',
          scriptSettingEvidence: [], visualDescription: '', evidence: [], occurrenceFacts: [{ sceneIndex: 1, text: '小明推开门。' }] }] }];
      await input.onChildResult(response);
      results.push(response);
    }
    const needsCorrection = round === 1 || alwaysInvalid;
    return { results, parentError: null, review: {
      accepted: input.tasks.filter(task => !needsCorrection || task.category !== 'scene_props').map(task => task.category),
      rework: needsCorrection ? [{ category: 'scene_props', instruction: requestedCorrection }] : [] } };
  } };
};

for (const kind of ['semantic', 'boundary']) test(`${kind} validation failure retains the parent's concrete correction in the next child input`, async t => {
  const args = await fixture(t), adapter = session({ kind });
  const result = await extractEpisodeCandidates({ ...args, runEpisodeSession: adapter.run });
  const attempts = adapter.dispatched.filter(task => task.category === 'scene_props');
  assert.match(attempts[1].instruction, new RegExp(requestedCorrection));
  assert.match(attempts[1].instruction, kind === 'semantic' ? /剧本设定/ : /完整 JSON/);
  assert.equal(result.status, 'succeeded');
  assert.equal(attempts.length, 2);
  assert.equal(adapter.dispatched.filter(task => task.category !== 'scene_props').length, 3);
  const state = await readEpisodeExtractionState(args.projectRoot, 1, args.document);
  for (const category of state.categories) {
    assert.equal(category.parentAcceptance.outputSha256, jsonSha256(category.response.output));
  }
  assert.equal(state.semanticReworkRounds, kind === 'semantic' ? 1 : 0);
  assert.equal(state.categories.find(task => task.category === 'scene_props').executionFailures, kind === 'boundary' ? 1 : 0);
});

test('parent contract failure preserves accepted answers and does not spend another semantic round', async t => {
  const args = await fixture(t), adapter = session({ kind: 'boundary' });
  let turns = 0;
  const result = await extractEpisodeCandidates({ ...args, runEpisodeSession: async input => {
    turns++;
    if (turns === 2) {
      assert.deepEqual(input.acceptedResults.map(item => item.category), ['people', 'creatures', 'narrative']);
      assert.deepEqual(input.correctionBaselines.map(item => item.category), ['people', 'creatures', 'narrative']);
    }
    if (turns === 3) {
      assert.ok(input.tasks.every(task => task.execute === false));
      assert.equal(input.parentReviewFeedback.code, 'EPISODE_PARENT_REVIEW_INVALID');
      return { results: [], review: { accepted: input.tasks.map(task => task.category), rework: [] }, parentError: null };
    }
    const round = await adapter.run(input);
    return turns === 2 ? { ...round, review: null, parentError: { code: 'EPISODE_PARENT_REVIEW_INVALID',
      message: '没有证据的重开不能派发子任务' } } : round;
  } });
  assert.equal(result.status, 'succeeded');
  const state = await readEpisodeExtractionState(args.projectRoot, 1, args.document);
  assert.equal(state.parentFailures, 1);
  assert.equal(state.semanticReworkRounds, 0);
  assert.equal(adapter.dispatched.filter(task => task.category === 'people').length, 1);
});

test('exhausted semantic rework retains both outstanding reasons without publishing or granting another round', async t => {
  const args = await fixture(t), adapter = session({ kind: 'semantic', alwaysInvalid: true });
  const result = await extractEpisodeCandidates({ ...args, runEpisodeSession: adapter.run });
  assert.equal(result.status, 'waiting_user_disposition');
  assert.equal(result.semanticReworkRounds, 2);
  assert.match(result.lastFailure.message, new RegExp(requestedCorrection));
  assert.match(result.lastFailure.message, /剧本设定/);
  assert.match(result.categories.find(task => task.category === 'scene_props').instruction, new RegExp(requestedCorrection));
  assert.equal(await readEpisodeCandidateResult(args.projectRoot, 1, args.document), null);
  assert.throws(() => transitionEpisodeDisposition(result, { operationId: 'try-again', disposition: 'retry' }),
    { code: 'EPISODE_SEMANTIC_REWORK_EXHAUSTED' });
});
