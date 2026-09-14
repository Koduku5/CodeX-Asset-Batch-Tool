import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareScreenplaySource } from '../src/server/screenplay-pipeline/source-document.mjs';
import { extractEpisodeCandidates } from '../src/server/screenplay-pipeline/episode-candidate-extraction.mjs';
import { readEpisodeExtractionState } from '../src/server/screenplay-pipeline/episode-extraction-state.mjs';
import { linkedEpisodeSessionFixture } from './fixtures/linked-episode-session.mjs';
import { runHostEpisodeSession } from '../src/server/screenplay-pipeline/host-episode-session.mjs';
import { episodeReviewCorrectionSchema } from '../src/server/screenplay-pipeline/episode-review-correction.mjs';

for (const mode of ['resolved', 'unresolved', 'invalid', 'source', 'conflict', 'resume', 'append_resume']) test(`review applies corrections without another model turn: ${mode}`, async t => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'ka-inline-review-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const { document: source } = await prepareScreenplaySource({ projectId: 'inline', filename: 'one.txt',
    buffer: Buffer.from('第1集\n1-1 日 内 大厅\n沈衡穿蓝衣走入大厅。'), createdAt: '2026-09-11T00:00:00.000Z', extractDocxText: async () => '' });
  const document = { ...source, phase: 'frozen' };
  const quote = { sceneIndex: 1, text: '沈衡穿蓝衣走入大厅。' };
  const finding = (id, path, value) => ({ id, kind: 'inconsistency', category: 'people', instruction: '按明确原文修正', paths: [path], evidence: [quote],
    correction: { reason: '原文明示姓名和衣服', patches: [{ path, valueJson: JSON.stringify(value) }] } });
  const findings = [finding('name', '/entities/0/name', '沈衡'), finding('visual', '/entities/0/visualForms/0/proposedName', '蓝衣')];
  if (mode === 'unresolved') findings[1].correction = null;
  if (mode === 'invalid') findings[1].correction.patches[0].valueJson = '123';
  if (mode === 'source') findings[1] = finding('visual', '/entities/0/visualForms/0/visualDescription', '红衣');
  if (mode === 'conflict') findings[1] = finding('visual', '/entities/0/name', '别的名字');
  if (mode === 'append_resume') findings.push({ ...finding('hall', '/entities/-', {
    name: '大厅', category: 'scenes', existingEntityId: null, revision: null, aliases: [], evidence: [quote],
    visualForms: [{ proposedName: '大厅【内景】', existingVisualId: null, scriptSetting: '', visualDescription: '',
      scriptSettingEvidence: [], evidence: [], occurrenceFacts: [quote],
      visualScope: { basis: 'observation', appliesTo: [quote], temporaryStates: [] } }]
  }), category: 'scene_props' });
  const phases = [], directed = [];
  const fixture = linkedEpisodeSessionFixture(task => ({ entities: task.category === 'people' ? [{
    name: '沈恒', category: 'characters', subjectKind: 'individual', existingEntityId: null, revision: null,
    aliases: [], identityFacts: [], relationships: [], evidence: [quote], visualForms: [{
      proposedName: '默认造型', existingVisualId: null, scriptSetting: '', visualDescription: '', scriptSettingEvidence: [], evidence: [],
      occurrenceFacts: [quote], visualScope: { basis: 'observation', appliesTo: [quote], temporaryStates: [] }
    }]
  }] : [] }), () => findings);
  const args = { projectRoot, document, episodeIndex: 1, operationId: 'inline', runEpisodeSession: async input => {
    phases.push(input.phase);
    if (input.phase === 'directed') directed.push(input.finding.id);
    return fixture(input);
  } };
  if (mode === 'resume' || mode === 'append_resume') {
    let applied = 0;
    await assert.rejects(extractEpisodeCandidates({ ...args, maybeFault: async point => {
      if (point === 'after_inline_correction' && ++applied === (mode === 'append_resume' ? 3 : 1)) throw new Error('process stopped');
    } }), /process stopped/);
    const state = await readEpisodeExtractionState(projectRoot, 1, document);
    assert.equal(state.directedResults.length, mode === 'append_resume' ? 3 : 1);
    assert.equal(state.categories[0].response.output.entities[0].name, '沈衡');
  }
  const result = await extractEpisodeCandidates(args);
  assert.equal(result.status, 'succeeded');
  assert.equal(result.directory.entities[0].name, '沈衡');
  assert.equal(phases.filter(phase => phase === 'review').length, 1);
  assert.deepEqual(directed, ['unresolved', 'invalid', 'source', 'conflict'].includes(mode) ? ['visual'] : []);
  assert.equal(result.directedResults.length, mode === 'append_resume' ? 3 : 2);
  assert.equal(result.directory.visuals[0].label, ['resolved', 'resume', 'append_resume'].includes(mode) ? '蓝衣' : '默认形态');
  if (mode === 'append_resume') assert.equal(result.directory.entities.filter(entity => entity.category === 'scenes').length, 1);
  assert.equal(result.directory.reviewCases.length, directed.length);
  const state = await readEpisodeExtractionState(projectRoot, 1, document);
  const identities = state.categories[0].attempts.map(attempt => `${attempt.threadId}:${attempt.turnId}`);
  assert.equal(new Set(identities).size, identities.length);
  await extractEpisodeCandidates(args);
  assert.equal(phases.filter(phase => phase === 'review').length, 1);
});

test('new host review calls require an explicit inline decision and preserve the saved response on replay', async () => {
  const requests = {};
  let calls = 0;
  const invocation = { phase: 'review', session: { requests }, reviewAttempt: 1, prompt: '查漏并修正', episode: { text: '原文' },
    retainedResults: [], outputSchema: episodeReviewCorrectionSchema(['people', 'scene_props', 'creatures']),
    authorizeDispatch: async () => {}, recordInvocationIdentity: async () => {},
    recordRequest: async (key, value) => { requests[key] = structuredClone(value); } };
  const runTurn = async ({ outputSchema }) => {
    calls++;
    assert.ok(outputSchema.properties.findings.items.required.includes('correction'));
    return { threadId: 'review', turnId: 'turn', output: { findings: [] }, toolCalls: [] };
  };
  const first = await runHostEpisodeSession({ invocation, runTurn });
  assert.deepEqual(await runHostEpisodeSession({ invocation, runTurn }), first);
  assert.equal(calls, 1);
});
