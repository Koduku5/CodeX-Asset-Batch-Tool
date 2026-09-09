import { coverageAnswerFixture, resolutionAnswerFixture } from './fixtures/screenplay-resolution.mjs';
import { nativeSessionFixture } from './fixtures/screenplay-native-session.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runParallelAssetMatching, buildRelatedMatchTasks } from '../src/server/screenplay-pipeline/parallel-asset-matching.mjs';
import { episodeCandidateOutputSchema } from '../src/server/screenplay-pipeline/episode-candidate-schema.mjs';
import { createSoftwareWorkspace } from '../src/server/software-workspace.mjs';
import { createScreenplayPipelineSupervisor } from '../src/server/screenplay-pipeline-supervisor.mjs';
import { installScreenplayAgentPromptFixtures } from './fixtures/screenplay-agent-prompts.mjs';
import { readScreenplayAgentPrompt } from '../src/server/screenplay-pipeline/agent-prompt-resource.mjs';

const fact = { sceneIndex: 1, text: '守卫放行。', sourceSpan: { startByte: 0, endByte: 15 } };
const candidate = (id, name, category, subjectKind) => ({
  candidateId: id, proposedName: name, category, episodeIndex: id === 'early' ? 1 : 5,
  sourceFingerprint: 'a'.repeat(64), scriptSetting: '', occurrenceFacts: [fact],
  entity: { localId: id, name, aliases: [], evidence: [fact], ...(subjectKind ? { subjectKind } : {}) }
});
const earlier = (kind = 'individual') => candidate('early', '守卫', 'extras', kind);
const later = () => ({ ...candidate('late', '陈七', 'characters'), entity: {
  localId: 'late', name: '陈七', aliases: [{ name: '守卫', evidence: [fact] }], evidence: [fact]
} });
const invocation = (candidates) => ({ inputFingerprint: 'b'.repeat(64), sourceFingerprint: 'a'.repeat(64),
  rules: { fingerprint: 'c'.repeat(64) }, episodeCandidateResults: [{ candidates }] });
const operation = (input, ids, category = 'characters', anchor = 'late') => ({
  type: 'group', candidateIds: ids, category, referenceCandidateId: ids.at(-1), identityCandidateId: anchor,
  entityId: '', visualId: '', visualVersion: 0, decision: 'new', reviewReasons: [],
  inputFingerprint: input.inputFingerprint, rulesFingerprint: input.rulesFingerprint
});

test('edited merge Markdown replaces all business prose and invalidates comparison checkpoints', async t => {
  const engineRoot = await mkdtemp(join(tmpdir(), 'ka-merge-rules-'));
  t.after(() => rm(engineRoot, { recursive: true, force: true }));
  await installScreenplayAgentPromptFixtures(engineRoot);
  const sharedAssetsRoot = join(engineRoot, 'assets');
  const promptFile = join(sharedAssetsRoot, '剧本资产分析', '实体视觉归并.md');
  const checkpoints = new Map();
  const calls = [];
  for (const category of ['extras', 'characters']) {
    const text = `用户规则：当前个体归为 ${category}。\n`;
    await writeFile(promptFile, text);
    const options = { invocation: invocation([earlier()]),
      prompt: await readScreenplayAgentPrompt({ sharedAssetsRoot, task: 'entity_visual_merge' }),
      readCheckpoint: async key => structuredClone(checkpoints.get(key) ?? null),
      writeCheckpoint: async (key, value) => checkpoints.set(key, structuredClone(value)),
      runTurn: async input => {
        if (input.phase === 'association_coverage') return coverageAnswerFixture(input);
        calls.push(input.prompt);
        assert.equal(input.prompt, text);
        return resolutionAnswerFixture(input, part => ({ operations: [operation(part, ['early'], category, 'early')] }));
      } };
    const result = await runParallelAssetMatching(options);
    assert.equal(result.operations[0].category, category);
    await runParallelAssetMatching({ ...options, runTurn: () => assert.fail('unchanged rules reuse checkpoints') });
  }
  assert.equal(calls.length, 2, 'new Markdown must not reuse an earlier rule result');
});

test('late aliases compare across actor categories even beyond the batch boundary', () => {
  const fillers = Array.from({ length: 70 }, (_, index) => candidate(`f${index}`, `独立人物${index}`, 'characters'));
  const tasks = buildRelatedMatchTasks([earlier(), ...fillers, later()]);
  assert.ok(tasks.some((task) => ['early', 'late'].every((id) => task.members.some((item) => item.candidateId === id))));
});

test('confirmed individual may change category, keeping original candidates and separate visuals', async () => {
  const candidates = [earlier(), later()]; const before = structuredClone(candidates);
  const result = await runParallelAssetMatching({ invocation: invocation(candidates), runTurn: async (input) => {
    if (input.phase === 'association_coverage') return coverageAnswerFixture(input);
    assert.match(input.prompt, /单集初步分类/);
    return resolutionAnswerFixture(input, part => {
      assert.equal(part.candidates[0].entity.subjectKind, 'individual');
      return { operations: [operation(part, ['early']), operation(part, ['late'])] };
    });
  } });
  assert.equal(result.operations.length, 2);
  assert.ok(result.operations.every((op) => op.category === 'characters' && op.identityCandidateId === 'late'));
  assert.deepEqual(candidates, before);
  const downgraded = await runParallelAssetMatching({ invocation: invocation([later()]), runTurn: async input => resolutionAnswerFixture(input, input => ({ operations: [operation(input, ['late'], 'extras')] })) });
  assert.equal(downgraded.operations[0].category, 'extras');
});

test('being a single NPC does not promote an extra to a character', async () => {
  const result = await runParallelAssetMatching({ invocation: invocation([earlier()]), runTurn: async input => resolutionAnswerFixture(input, input => ({ operations: [operation(input, ['early'], 'extras', 'early')] })) });
  assert.equal(result.operations[0].category, 'extras');
  assert.equal(result.operations[0].decision, 'new');
});

test('explicit category review preserves each category and caches a source-backed pending result', async () => {
  const candidates = [candidate('person', '林舟', 'characters'), candidate('creature', '林舟', 'creatures'),
    candidate('umbrella', '蓝色雨伞', 'props')];
  const before = structuredClone(candidates), checkpoints = new Map();
  const runTurn = async input => resolutionAnswerFixture(input, part => ({
    status: part.candidates[0].category === 'props' ? 'decided' : 'source_insufficient',
    reason: part.candidates[0].category === 'props' ? '' : '当前原文没有确认同名人物与生物的关系。',
    operations: part.candidates.map(item => ({ ...operation(part, [item.candidateId], item.category, item.candidateId),
      ...(item.category === 'props' ? {} : { decision: 'pending', reviewReasons: ['category'] }) }))
  }));
  const options = { invocation: invocation(candidates), runTurn,
    readCheckpoint: async key => structuredClone(checkpoints.get(key) ?? null),
    writeCheckpoint: async (key, value) => checkpoints.set(key, structuredClone(value)) };
  const result = await runParallelAssetMatching(options);
  assert.equal(result.operations.length, 3);
  for (const id of ['person', 'creature']) {
    const op = result.operations.find(item => item.candidateIds.includes(id));
    assert.deepEqual(op.candidateIds, [id]);
    assert.equal(op.category, candidates.find(item => item.candidateId === id).category);
    assert.equal(op.decision, 'pending'); assert.ok(op.reviewReasons.includes('category'));
    assert.equal(op.reviewRationale, '当前原文没有确认同名人物与生物的关系。');
  }
  assert.equal(result.operations.find(item => item.candidateIds.includes('umbrella')).decision, 'new');
  assert.deepEqual(candidates, before);
  assert.deepEqual((await runParallelAssetMatching({ ...options, runTurn: () => assert.fail('reuse validated answers') })).operations, result.operations);
});

for (const kind of ['group', 'unknown', undefined]) test(`rejects promotion of ${kind ?? 'legacy unspecified'} extras`, async () => {
  const early = earlier(kind); if (kind === undefined) delete early.entity.subjectKind;
  await assert.rejects(runParallelAssetMatching({ invocation: invocation([early, later()]), runTurn: async input => resolutionAnswerFixture(input, input => ({ operations: [operation(input, ['early', 'late'])] })) }));
});

test('group cannot share an individual identity even when both are assigned extras', async () => {
  await assert.rejects(runParallelAssetMatching({ invocation: invocation([earlier('group'), later()]), runTurn: async input => resolutionAnswerFixture(input, input => ({ operations: [operation(input, ['early', 'late'], 'extras')] })) }), /群体/);
});

test('conflicting categories for one identity cannot be accepted as a completed answer', async () => {
  await assert.rejects(runParallelAssetMatching({ invocation: invocation([earlier(), later()]),
    runTurn: async input => resolutionAnswerFixture(input, part => ({
      operations: [operation(part, ['early'], 'extras'), operation(part, ['late'])]
    })) }), { retriesExhausted: true, failureCode: 'MATCHING_TASK_OUTPUT_INVALID' });
});

test('v7 requires individual/group/unknown for extras and preserves the v6 schema', () => {
  const args = { episodeIndex: 1, category: 'extras', sourceFingerprint: 'a'.repeat(64) };
  const quote = { sceneIndex: 1, text: '守卫放行。' };
  const output = { ...args, narrativeEvents: [], entities: [{ name: '守卫', aliases: [], evidence: [quote],
    visualForms: [{ proposedName: '守卫', scriptSetting: '', evidence: [quote] }] }] };
  const validate = new Ajv2020().compile(episodeCandidateOutputSchema({ ...args, version: 7 }));
  assert.equal(validate(output), false);
  assert.equal(new Ajv2020().compile(episodeCandidateOutputSchema({ ...args, version: 6 }))(output), true);
  output.entities[0].subjectKind = 'individual'; assert.equal(validate(output), true);
  output.entities[0].subjectKind = 'named'; assert.equal(validate(output), false);
});

test('public pipeline reclassifies early single extra through review and publication, retaining the troop', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-actor-classification-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const engineRoot = join(root, 'engine'); await installScreenplayAgentPromptFixtures(engineRoot);
  const workspace = createSoftwareWorkspace({ softwareRoot: join(root, 'software'), engineRoot });
  const firstText = '一队守卫站在城门旁。一个守卫抬起左手，放行主角。';
  const laterText = '队长指着陈七：“他就是当初抬起左手放你进城的那个守卫。”';
  const supervisor = createScreenplayPipelineSupervisor({ workspace,
    runEpisodeSession: nativeSessionFixture((task, input) => {
      if (task.category === 'narrative') return { narrativeEvents: [] };
      if (task.category !== 'people') return { entities: [] };
      const quote = { sceneIndex: input.episode.scenes[0].sceneIndex, text: input.episodeIndex === 1 ? firstText : laterText };
      const entity = (name, category, subjectKind) => ({ name, category, subjectKind, aliases: [], evidence: [quote],
        visualForms: [{ proposedName: name, scriptSetting: '', visualDescription: '', scriptSettingEvidence: [], evidence: [], occurrenceFacts: [quote] }] });
      return { entities: input.episodeIndex === 1 ? [entity('放行的守卫', 'extras', 'individual'), entity('守卫队伍', 'extras', 'group')]
        : [{ ...entity('陈七', 'characters', 'individual'), aliases: [{ name: '放行的守卫', evidence: [quote] }] }] };
    }), runMergeTurn: async (input) => {
    if (input.forms) return { assessments: input.forms.map((form) => ({ formId: form.formId,
      status: 'assessed', level: 'general', reason: '此测试只验证分类发布。', tags: [], focus: '', evidenceIds: form.evidenceIds })),
      links: [], requestedSceneIds: [] };
    return resolutionAnswerFixture(input, part => {
      const person = part.candidates.find(item => item.entity.name === '陈七');
      const guard = part.candidates.find(item => item.entity.name === '放行的守卫');
      const troop = part.candidates.find(item => item.entity.subjectKind === 'group');
      return { operations: person ? [operation(part, [guard.candidateId, person.candidateId], 'characters', person.candidateId)]
        : [operation(part, [troop.candidateId], 'extras', troop.candidateId)] };
    });
  } });
  const project = await supervisor.createProject({ displayName: '跨集人物分类', screenplay: { filename: 'guards.txt',
    buffer: Buffer.from(`第一集\n第1场 城门\n${firstText}\n第二集\n第1场 营房\n${laterText}`) } });
  await supervisor.start({ projectId: project.projectId });
  const source = await supervisor.extractEpisode({ projectId: project.projectId, episodeIndex: 1, operationId: 'extract-one' });
  await supervisor.extractEpisode({ projectId: project.projectId, episodeIndex: 2, operationId: 'extract-two' });
  assert.ok(source.candidates.every((item) => item.category === 'extras'));
  await supervisor.runScheduler({ projectId: project.projectId, operationId: 'merge-actors' });
  const review = await supervisor.startReview({ projectId: project.projectId });
  assert.equal(review.unresolvedCases.length, 0);
  assert.equal(review.draft.assets.length, 2);
  assert.equal(review.draft.assets.find((item) => item.category === 'characters').candidateIds.length, 2);
  const sealed = await supervisor.sealReview({ projectId: project.projectId, operationId: 'seal-actors', sourceRevision: review.draft.reference });
  assert.ok(sealed);
  const { IdentitySealStore } = await import('../src/server/screenplay-pipeline/identity-seal-store.mjs');
  const formal = await new IdentitySealStore((await workspace.getProject(project.projectId)).projectRoot).readCurrent();
  assert.equal(formal.assets.length, 2);
  assert.equal(formal.assets.find((item) => item.category === 'characters').appearanceCount, 2);
  assert.match(formal.assets.find((item) => item.category === 'characters').assetId, /^CHAR-.*-EP1$/);
  assert.equal(formal.assets.find((item) => item.category === 'extras').assetName, '守卫队伍');
});
