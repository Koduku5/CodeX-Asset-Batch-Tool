import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareScreenplaySource } from '../src/server/screenplay-pipeline/source-document.mjs';
import { extractEpisodeCandidates } from '../src/server/screenplay-pipeline/episode-candidate-extraction.mjs';
import { readEpisodeCandidateResult, writeEpisodeCandidateResult } from '../src/server/screenplay-pipeline/episode-candidate-store.mjs';
import { readEpisodeExtractionState } from '../src/server/screenplay-pipeline/episode-extraction-state.mjs';
import { canonicalEpisodeNarrative } from '../src/server/screenplay-pipeline/episode-narrative.mjs';
import { buildNarrativeInput } from '../src/server/screenplay-pipeline/narrative-project.mjs';
import { runParallelAssetMatching } from '../src/server/screenplay-pipeline/parallel-asset-matching.mjs';
import { assessNarrativeForms } from '../src/server/screenplay-pipeline/narrative-assessment.mjs';
import { nativeSessionFixture } from './fixtures/screenplay-native-session.mjs';
import { resolutionAnswerFixture } from './fixtures/screenplay-resolution.mjs';

const first = '黑帽子穿着黑色外套，把一把铁钥匙放在桌上。';
const second = '黑帽子仍穿黑色外套，离开房间。';
const reveal = '黑帽子摘下帽子：“我就是小明。”';
const payoff = '门锁终于打开，所有人获救。';
const fixture = async t => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'ka-narrative-native-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const { document } = await prepareScreenplaySource({ projectId: 'narrative-native', filename: '剧本.txt',
    buffer: Buffer.from(`第一集\n第1场 房间\n${first}\n第2场 走廊\n${second}\n第二集\n第1场 门前\n${reveal}\n第2场 出口\n${payoff}`),
    createdAt: '2026-09-10T00:00:00.000Z', extractDocxText: async () => '' });
  return { projectRoot, document: { ...document, phase: 'frozen' }, episodeIndex: 1, operationId: 'native-one' };
};
const answer = (task, input) => {
  const quote = { sceneIndex: input.episode.scenes[0].sceneIndex, text: input.episodeIndex === 1 ? first : reveal };
  if (task.category === 'narrative') return { narrativeEvents: [
    { summary: input.episodeIndex === 1 ? '留下铁钥匙' : '揭露小明身份',
      participants: [{ name: '黑帽子', role: '行动者', evidence: [quote] }], evidence: [quote] },
    ...(input.episodeIndex === 2 ? [{ summary: '众人获救', participants: [],
      evidence: [{ sceneIndex: input.episode.scenes[1].sceneIndex, text: payoff }] }] : [])] };
  return { entities: task.category === 'people' ? [{ name: input.episodeIndex === 1 ? '黑帽子' : '小明',
    category: 'characters', subjectKind: 'individual',
    aliases: input.episodeIndex === 2 ? [{ name: '黑帽子', evidence: [quote] }] : [], evidence: [quote],
    visualForms: [{ proposedName: '黑色外套', scriptSetting: '', scriptSettingEvidence: [], visualDescription: '', evidence: [],
      occurrenceFacts: input.episodeIndex === 1 ? [quote, { sceneIndex: input.episode.scenes[1].sceneIndex, text: second }] : [quote] }] }] : [] };
};
const operation = input => {
  const ids = input.candidates.map(c => c.candidateId);
  return { type: 'group', category: 'characters', candidateIds: ids, referenceCandidateId: ids[0], identityCandidateId: ids[0],
    entityId: '', visualId: '', visualVersion: 0, decision: 'new', reviewReasons: [] };
};

test('native four-task extraction retains repeated appearances and independently persisted narrative', async t => {
  const args = await fixture(t), calls = [];
  const result = await extractEpisodeCandidates({ ...args, runEpisodeSession: nativeSessionFixture(answer, task => calls.push(task.category)) });
  assert.deepEqual(calls, ['people', 'scene_props', 'creatures', 'narrative']);
  assert.equal(result.checkpoints.length, 4); assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].occurrenceFacts.length, 2);
  assert.ok(result.checkpoints.filter(c => c.category !== 'narrative').every(c => !Object.hasOwn(c, 'narrativeEvents')));
  assert.equal(result.checkpoints.find(c => c.category === 'narrative').narrativeEvents.length, 1);
  assert.deepEqual(await readEpisodeCandidateResult(args.projectRoot, 1, args.document), result);
  await extractEpisodeCandidates({ ...args, runEpisodeSession: () => assert.fail('completed episode must not run again') });
});

test('unknown narrative receipt resumes its original turn and keeps three successful siblings', async t => {
  const args = await fixture(t); let original; const calls = [];
  const native = nativeSessionFixture(answer, task => calls.push(task.category));
  const pending = await extractEpisodeCandidates({ ...args, runEpisodeSession: input => native({ ...input,
    onChildResult: async result => {
      if (result.category === 'narrative') { original = result; throw Object.assign(new Error('lost original receipt'), { outcomeUnknown: true }); }
      return input.onChildResult(result);
    } }) });
  assert.equal(pending.status, 'reconciling_outcome');
  assert.equal(await readEpisodeCandidateResult(args.projectRoot, 1, args.document), null);
  const recovered = await extractEpisodeCandidates({ ...args, recoverOnly: true, runEpisodeSession: async input => {
    assert.equal(input.reconcile, true);
    assert.deepEqual(input.tasks.filter(task => task.execute).map(task => task.category), ['narrative']);
    await input.onChildResult(original);
    return { session: input.session, results: [original], review: { accepted: input.tasks.map(task => task.category), rework: [] }, parentError: null };
  } });
  assert.equal(recovered.status, 'succeeded'); assert.equal(calls.length, 4);
  const state = await readEpisodeExtractionState(args.projectRoot, 1, args.document);
  assert.equal(state.categories.find(c => c.category === 'narrative').attempts.at(-1).turnId, original.turnId);
});

test('publication crash before aggregate journal commit recovers without new model work', async t => {
  const args = await fixture(t);
  await assert.rejects(extractEpisodeCandidates({ ...args, runEpisodeSession: nativeSessionFixture(answer), commit: async operation => {
    const value = await operation();
    if (value.status === 'succeeded' && !value.categories) throw new Error('after immutable publication');
    return value;
  } }), /after immutable publication/);
  const saved = await readEpisodeCandidateResult(args.projectRoot, 1, args.document); assert.ok(saved);
  assert.deepEqual(await extractEpisodeCandidates({ ...args, runEpisodeSession: () => assert.fail('already durable') }), saved);
  const state = await readEpisodeExtractionState(args.projectRoot, 1, args.document);
  assert.equal(state.status, 'succeeded'); assert.deepEqual(state.checkpoints, saved.checkpoints);
});

test('narrative participant and persisted checkpoint quotes cannot invent or replace source evidence', async t => {
  const args = await fixture(t);
  const result = await extractEpisodeCandidates({ ...args, runEpisodeSession: nativeSessionFixture(answer) });
  const episode = args.document.episodes[0];
  const output = { episodeIndex: 1, category: 'narrative', sourceFingerprint: args.document.sourceFingerprint,
    ...answer({ category: 'narrative' }, { episodeIndex: 1, episode }) };
  output.narrativeEvents[0].participants[0].evidence[0].text = '原文不存在';
  assert.throws(() => canonicalEpisodeNarrative({ output, episode, document: args.document }), /定位|找不到/);
  result.checkpoints.find(c => c.category === 'narrative').narrativeEvents[0].evidence[0].text = '篡改持久证据';
  await assert.rejects(writeEpisodeCandidateResult(args.projectRoot, result, args.document), /checkpoint/);
});

test('late identity reveal and participant-free consequence reach coverage and full-plot importance', async t => {
  const args = await fixture(t);
  const results = [await extractEpisodeCandidates({ ...args, runEpisodeSession: nativeSessionFixture(answer) }),
    await extractEpisodeCandidates({ ...args, episodeIndex: 2, operationId: 'native-two', runEpisodeSession: nativeSessionFixture(answer) })];
  const coveredEvents = new Set();
  const matched = await runParallelAssetMatching({ invocation: { episodeCandidateResults: results,
    sourceFingerprint: args.document.sourceFingerprint, inputFingerprint: 'input', rules: { fingerprint: 'rules' } },
    document: args.document, runTurn: async input => {
      for (const event of input.events ?? []) coveredEvents.add(event.eventId);
      return resolutionAnswerFixture(input, item => ({ operations: [operation(item)] }));
    } });
  assert.equal(matched.operations.length, 1); assert.equal(matched.operations[0].candidateIds.length, 2);
  const input = buildNarrativeInput(args.document, results, matched.operations);
  assert.equal(input.events.length, 3);
  assert.equal(input.events[0].participants[0].entityId, null, 'retrieval is not confirmed identity');
  const consequence = input.events.find(e => e.summary === '众人获救');
  assert.deepEqual(consequence.participants, []); assert.ok(coveredEvents.has(consequence.eventId));
  let calls = 0;
  const assessment = await assessNarrativeForms({ ...input, evidence: [...input.evidence.values()],
    sourceFingerprint: args.document.sourceFingerprint, prompt: '按完整剧情逐资产评估',
    runTurn: async payload => {
      calls++; assert.equal(payload.forms.length, input.forms.length); assert.equal(payload.events.length, 3);
      assert.ok(payload.evidence.some(e => e.text === reveal)); assert.ok(payload.evidence.some(e => e.text === payoff));
      return { assessments: payload.forms.map(form => ({ formId: form.formId, status: 'assessed', level: 'important',
        reason: '身份揭露', tags: [], focus: '', evidenceIds: form.evidenceIds })), links: [], requestedSceneIds: [] };
    } });
  assert.equal(calls, 1); assert.equal(assessment.assessments.length, input.forms.length);
});
