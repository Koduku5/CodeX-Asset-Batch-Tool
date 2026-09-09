import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSoftwareWorkspace } from '../src/server/software-workspace.mjs';
import { createScreenplayPipelineSupervisor } from '../src/server/screenplay-pipeline-supervisor.mjs';
import { installScreenplayAgentPromptFixtures } from './fixtures/screenplay-agent-prompts.mjs';
import { nativeSessionFixture } from './fixtures/screenplay-native-session.mjs';
import { coverageAnswerFixture, resolutionAnswerFixture } from './fixtures/screenplay-resolution.mjs';
import { readMergeAttemptState } from '../src/server/screenplay-pipeline/merge-block-attempt-state.mjs';
import { jsonSha256 } from '../src/server/screenplay-pipeline/episode-candidate-schema.mjs';

test('current-epoch recovery preserves a prior-epoch failure budget after pause and continue', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ka-matching-epoch-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const engineRoot = join(root, 'engine');
  await installScreenplayAgentPromptFixtures(engineRoot);
  const workspace = createSoftwareWorkspace({ softwareRoot: join(root, 'software'), engineRoot });
  let stopAtClaim = false, breakAfterFailure = true, calls = 0, saved;
  const supervisor = createScreenplayPipelineSupervisor({ workspace,
    mergeMaybeFault: async point => {
      if (point === 'after_claim' && stopAtClaim) throw new Error('test process stopped after persisting known failure');
    },
    runEpisodeSession: nativeSessionFixture(task => task.category === 'narrative' ? { narrativeEvents: [{ summary: '林舟候车',
      participants: [{ name: '林舟', role: '候车人', evidence: [{ sceneIndex: 1, text: '林舟等车。' }] }],
      evidence: [{ sceneIndex: 1, text: '林舟等车。' }] }] }
      : { entities: task.category === 'people' ? [{ name: '林舟', category: 'characters', subjectKind: 'individual', aliases: [],
        evidence: [], visualForms: [{ proposedName: '林舟', scriptSetting: '', visualDescription: '', scriptSettingEvidence: [],
          evidence: [], occurrenceFacts: [{ sceneIndex: 1, text: '林舟等车。' }] }] }] : [] }),
    runMergeTurn: async (input, control) => {
      if (input.phase === 'association_coverage') return coverageAnswerFixture(input);
      if (input.forms) {
        if (breakAfterFailure) { stopAtClaim = true; throw new Error('known assessment failure'); }
        return { assessments: input.forms.map(form => ({ formId: form.formId,
          status: 'assessed', level: 'general', reason: '恢复协议核对', tags: [], focus: '', evidenceIds: form.evidenceIds })), links: [], requestedSceneIds: [] };
      }
      calls++;
      saved = resolutionAnswerFixture(input, part => ({ operations: part.candidates.map(item => ({ type: 'group', category: item.category,
        candidateIds: [item.candidateId], referenceCandidateId: item.candidateId, identityCandidateId: item.candidateId,
        reviewReasons: [], inputFingerprint: input.inputFingerprint, rulesFingerprint: input.rulesFingerprint,
        decision: 'new', entityId: '', visualId: '', visualVersion: 0 })) }));
      if (breakAfterFailure) return saved;
      await control.recordThreadIdentity({ threadId: 'epoch-two-thread' });
      await control.recordDispatchIntent({ threadId: 'epoch-two-thread' });
      await control.recordInvocationIdentity({ threadId: 'epoch-two-thread', turnId: 'epoch-two-turn' });
      throw Object.assign(new Error('lost current epoch answer'), { outcomeUnknown: true });
    },
    reconcileMergeTurn: async identity => {
      assert.equal(identity.threadId, 'epoch-two-thread');
      assert.equal(identity.turnId, 'epoch-two-turn');
      return saved;
    }
  });
  const { projectId } = await supervisor.createProject({ displayName: '跨轮恢复预算',
    screenplay: { filename: 'recovery.txt', buffer: Buffer.from('第一集\n第1场 车站\n林舟等车。') } });
  const frozen = await supervisor.start({ projectId });
  await supervisor.extractEpisode({ projectId, episodeIndex: 1, operationId: 'extract' });
  const request = { projectId, operationId: 'merge', expectedPredecessor: null,
    expectedRunFence: frozen.mergeBlocks[0].runFence };
  await assert.rejects(supervisor.mergeFirstBlock(request), { code: 'MERGE_BLOCK_BLOCKED' });
  const { projectRoot } = await workspace.getProject(projectId);
  const blocked = await readMergeAttemptState(projectRoot, 'block-001');
  assert.equal(blocked.attempts, 1, 'one outer failure represents the exhausted per-form budget');
  await supervisor.retryBlockedMerge({ projectId, blockId: 'block-001', operationId: 'grant-five', expectedAttemptHash: jsonSha256(blocked) });
  const budget = await readMergeAttemptState(projectRoot, 'block-001');
  await supervisor.pause({ projectId, operationId: 'pause' });
  const continued = await supervisor.continue({ projectId, operationId: 'continue' });
  request.expectedRunFence = continued.run.runFence;
  await appendFile(join(workspace.sharedAssetsRoot, '剧本资产分析/实体视觉归并.md'), '\n核对更新后的默认视觉约定。\n');
  stopAtClaim = false; breakAfterFailure = false;
  await assert.rejects(supervisor.mergeFirstBlock(request), { outcomeUnknown: true });
  assert.deepEqual(await readMergeAttemptState(projectRoot, 'block-001'), budget);
  assert.equal((await supervisor.mergeFirstBlock(request)).status, 'committed');
  assert.equal(calls, 2);
});

for (const phase of ['matching', 'importance']) test(`public ${phase} recovery reconnects the exact pending packet and never submits its successful result twice`, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ka-matching-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const engineRoot = join(root, 'engine');
  await installScreenplayAgentPromptFixtures(engineRoot);
  const workspace = createSoftwareWorkspace({ softwareRoot: join(root, 'software'), engineRoot });
  let calls = 0, coverageCalls = 0, recoveryCalls = 0, completed = false, saved;
  const dependencies = { workspace,
    runEpisodeSession: nativeSessionFixture(task => task.category === 'narrative' ? { narrativeEvents: [{ summary: '林舟候车',
      participants: [{ name: '林舟', role: '候车人', evidence: [{ sceneIndex: 1, text: '林舟等车。' }] }],
      evidence: [{ sceneIndex: 1, text: '林舟等车。' }] }] }
      : { entities: task.category === 'people' ? [{ name: '林舟', category: 'characters', subjectKind: 'individual', aliases: [],
        evidence: [], visualForms: [{ proposedName: '林舟', scriptSetting: '', visualDescription: '', scriptSettingEvidence: [],
          evidence: [], occurrenceFacts: [{ sceneIndex: 1, text: '林舟等车。' }] }] }] : [] }),
    runMergeTurn: async (input, control) => {
      if (input.phase === 'association_coverage') { coverageCalls++; return coverageAnswerFixture(input); }
      if (input.forms) {
        const assessed = { assessments: input.forms.map(form => ({ formId: form.formId,
        status: 'assessed', level: 'general', reason: '仅验证恢复协议', tags: [], focus: '', evidenceIds: form.evidenceIds })),
          links: [], requestedSceneIds: [] };
        if (phase === 'matching') return assessed;
        saved = assessed;
        await control.recordThreadIdentity({ threadId: 'matching-thread' });
        await control.recordDispatchIntent({ threadId: 'matching-thread' });
        await control.recordInvocationIdentity({ threadId: 'matching-thread', turnId: 'matching-turn' });
        throw Object.assign(new Error('lost importance connection'), { outcomeUnknown: true });
      }
      calls++;
      saved = resolutionAnswerFixture(input, part => ({ operations: part.candidates.map(item => ({ type: 'group', category: item.category,
        candidateIds: [item.candidateId], referenceCandidateId: item.candidateId, identityCandidateId: item.candidateId,
        reviewReasons: [], inputFingerprint: input.inputFingerprint, rulesFingerprint: input.rulesFingerprint,
        decision: 'new', entityId: '', visualId: '', visualVersion: 0 })) }));
      if (phase === 'importance') return saved;
      await control.recordThreadIdentity({ threadId: 'matching-thread' });
      await control.recordDispatchIntent({ threadId: 'matching-thread' });
      await control.recordInvocationIdentity({ threadId: 'matching-thread', turnId: 'matching-turn' });
      throw Object.assign(new Error('lost connection'), { outcomeUnknown: true });
    },
    reconcileMergeTurn: async identity => {
      recoveryCalls++;
      assert.equal(identity.threadId, 'matching-thread'); assert.equal(identity.turnId, 'matching-turn');
      if (!completed) throw Object.assign(new Error('still running'), { outcomeUnknown: true });
      return saved;
    }
  };
  let supervisor = createScreenplayPipelineSupervisor(dependencies);
  const { projectId } = await supervisor.createProject({ displayName: '恢复消解',
    screenplay: { filename: 'recovery.txt', buffer: Buffer.from('第一集\n第1场 车站\n林舟等车。') } });
  const frozen = await supervisor.start({ projectId });
  await supervisor.extractEpisode({ projectId, episodeIndex: 1, operationId: 'extract' });
  const request = { projectId, operationId: 'merge', expectedPredecessor: null,
    expectedRunFence: frozen.mergeBlocks[0].runFence };
  await assert.rejects(supervisor.mergeFirstBlock(request), { outcomeUnknown: true });
  supervisor = createScreenplayPipelineSupervisor(dependencies);
  await assert.rejects(supervisor.mergeFirstBlock(request), { outcomeUnknown: true });
  assert.equal(calls, 1); assert.equal(recoveryCalls, 1);
  completed = true;
  await supervisor.mergeFirstBlock(request);
  assert.equal(calls, 1); assert.equal(recoveryCalls, 2);
  assert.equal(coverageCalls, 1, 'recovery must reuse the completed coverage pass, including its events');
  await supervisor.mergeFirstBlock(request);
  assert.equal(calls, 1); assert.equal(recoveryCalls, 2);
  assert.equal((await supervisor.getStatus({ projectId })).mergeBlocks[0].status, 'committed');
});
