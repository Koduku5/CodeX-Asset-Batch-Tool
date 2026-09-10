import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareScreenplaySource } from '../src/server/screenplay-pipeline/source-document.mjs';
import { extractEpisodeCandidates } from '../src/server/screenplay-pipeline/episode-candidate-extraction.mjs';
import { readEpisodeCandidateResult } from '../src/server/screenplay-pipeline/episode-candidate-store.mjs';
import { createEpisodeExtractionState, writeEpisodeExtractionState, readEpisodeExtractionState } from '../src/server/screenplay-pipeline/episode-extraction-state.mjs';
import { workbenchEvidence, workbenchIdentityEvidence } from '../src/server/production-workbench-evidence.mjs';
import { buildRelatedMatchTasks } from '../src/server/screenplay-pipeline/parallel-asset-matching.mjs';

// Validate transport and persistence of distinct evidence purposes, not model extraction quality.
const setting = '宿主苏宇，年龄18岁，体质20（正常50）';
const condition = '宿主目前体质过弱，肺活量与身体机能无法达到专业演唱水平';
const phone = '△就在这时，手机传来震动，林通拿起手机一看，居然出现了新消息。';
const quote = text => ({ sceneIndex: 1, text });
const fixture = async (t, secondEpisode = false) => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'ka-evidence-purpose-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const { document } = await prepareScreenplaySource({ projectId: 'evidence-purpose', filename: 'script.txt',
    buffer: Buffer.from(`第1集\n第1场 房间\n${setting}\n${condition}\n${phone}${secondEpisode ? '\n第2集\n第2场 空房间\n房间空无一人。' : ''}`),
    createdAt: '2026-09-09T00:00:00.000Z', extractDocxText: async () => '' });
  return { projectRoot, document: { ...document, phase: 'frozen' }, episodeIndex: 1, operationId: 'evidence-purpose' };
};
const adapter = (visualDescription = '年龄18岁') => {
  let round = 0;
  return async input => {
    round++;
    await input.recordSession({ ...input.session, parentThreadId: 'parent' });
    const results = [];
    for (const task of input.tasks.filter(task => task.execute)) {
      const output = { episodeIndex: 1, sourceFingerprint: input.sourceFingerprint, category: task.category,
        ...(task.category === 'narrative' ? { narrativeEvents: [] } : { entities: [] }) };
      if (task.category === 'people') output.entities = [
        { name: '苏宇', category: 'characters', subjectKind: 'individual', aliases: [], evidence: [], identityFacts: [], relationships: [], retrievalHints: [],
          visualForms: [{ proposedName: '苏宇', scriptSetting: `${setting}\n${condition}`, visualDescription,
            scriptSettingEvidence: [quote(setting), quote(condition)], evidence: [quote(setting)], occurrenceFacts: [quote(setting)] }] },
        { name: '林通', category: 'characters', subjectKind: 'individual', aliases: [], evidence: [], identityFacts: [], relationships: [], retrievalHints: [],
          visualForms: [{ proposedName: '林通', scriptSetting: '', visualDescription: '', scriptSettingEvidence: [], evidence: [], occurrenceFacts: [quote(phone)] }] }
      ];
      const response = { category: task.category, threadId: task.category, turnId: `turn-${round}`, output, toolCalls: [] };
      await input.onChildResult(response);
      results.push(response);
    }
    return { results, review: { accepted: input.tasks.map(task => task.category), rework: [] }, parentError: null };
  };
};

test('the stored visual excerpt excludes nonvisual setting while retaining its full source and independent occurrences', async t => {
  const args = await fixture(t);
  await extractEpisodeCandidates({ ...args, runEpisodeSession: adapter() });
  const stored = await readEpisodeCandidateResult(args.projectRoot, 1, args.document);
  const suyu = stored.candidates.find(candidate => candidate.entity.name === '苏宇');
  const lintong = stored.candidates.find(candidate => candidate.entity.name === '林通');
  assert.equal(suyu.visualDescription, '年龄18岁');
  assert.equal(suyu.scriptSetting, `${setting}\n${condition}`);
  const [{ input }] = buildRelatedMatchTasks(stored.candidates);
  const packed = input.candidates.find(candidate => candidate.candidateId === suyu.candidateId);
  assert.equal(input.texts[packed.visualDescriptionTextId], '年龄18岁');
  assert.deepEqual(packed.scriptSettingEvidenceIds.map(id => input.texts[input.evidence[id].textId]), [setting, condition]);
  const visual = workbenchEvidence({ asset: { candidateIds: [suyu.candidateId] }, candidates: [suyu], document: args.document, catalog: null });
  assert.equal(visual.visualDescription, '年龄18岁');
  assert.deepEqual(visual.scriptSettingEvidence.map(quote => quote.text), [setting, condition]);
  assert.equal(lintong.visualDescription, '');
  assert.equal(lintong.scriptSetting, '');
  assert.deepEqual(workbenchIdentityEvidence(lintong, args.document).identityEvidence, []);
  const phoneEvidence = workbenchEvidence({ asset: { candidateIds: [lintong.candidateId] }, candidates: [lintong], document: args.document, catalog: null });
  assert.deepEqual(phoneEvidence.scriptEvidence, []);
  assert.equal(phoneEvidence.occurrences[0].text, phone);
});

test('invented appearance cannot be published by borrowing unrelated original evidence', async t => {
  const args = await fixture(t);
  const result = await extractEpisodeCandidates({ ...args, runEpisodeSession: adapter('身材瘦弱') });
  assert.equal(result.status, 'waiting_user_disposition');
  assert.equal(result.semanticReworkRounds, 2);
  assert.equal(await readEpisodeCandidateResult(args.projectRoot, 1, args.document), null);
});

test('an earlier unfinished candidate contract is preserved and requires reanalysis rather than mixing field meanings', async t => {
  const args = await fixture(t);
  const old = createEpisodeExtractionState({ ...args, schemaVersion: 10 });
  await writeEpisodeExtractionState(args.projectRoot, old, args.document);
  await assert.rejects(() => extractEpisodeCandidates({ ...args, runEpisodeSession: () => assert.fail('old checkpoints cannot dispatch new fields') }),
    { code: 'EPISODE_EXTRACTION_RESTART_REQUIRED' });
  assert.deepEqual(await readEpisodeExtractionState(args.projectRoot, 1, args.document), old);
});

test('a new episode cannot introduce a different candidate contract into an existing partial project', async t => {
  const args = await fixture(t, true);
  const old = createEpisodeExtractionState({ ...args, schemaVersion: 10 });
  await writeEpisodeExtractionState(args.projectRoot, old, args.document);
  await assert.rejects(extractEpisodeCandidates({ ...args, episodeIndex: 2, operationId: 'new-second-episode',
    runEpisodeSession: () => assert.fail('a different episode must not bypass the contract barrier') }),
  { code: 'EPISODE_EXTRACTION_RESTART_REQUIRED' });
  assert.equal(await readEpisodeExtractionState(args.projectRoot, 2, args.document), null);
  assert.deepEqual(await readEpisodeExtractionState(args.projectRoot, 1, args.document), old);
});
