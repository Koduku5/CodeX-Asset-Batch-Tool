import assert from 'node:assert/strict';
import { nativeSessionFixture } from './fixtures/screenplay-native-session.mjs';
import { coverageAnswerFixture, resolutionAnswerFixture } from './fixtures/screenplay-resolution.mjs';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as attempts from '../src/server/screenplay-pipeline/merge-block-attempt-state.mjs';
import { screenplayPipelinePaths } from '../src/server/screenplay-pipeline/contracts.mjs';
import { jsonSha256 } from '../src/server/screenplay-pipeline/episode-candidate-schema.mjs';
import { createSoftwareWorkspace } from '../src/server/software-workspace.mjs';
import { createScreenplayPipelineSupervisor } from '../src/server/screenplay-pipeline-supervisor.mjs';
import { installScreenplayAgentPromptFixtures } from './fixtures/screenplay-agent-prompts.mjs';
import { readScreenplayPipelineState } from '../src/server/screenplay-pipeline/state-store.mjs';
import { readMergeBlocks } from '../src/server/screenplay-pipeline/first-merge-block-state.mjs';
import { admitScreenplayCall, settleScreenplayCall } from '../src/server/screenplay-pipeline/run-control.mjs';
import { recordMergeClaim, recordMergeTurnStart, clearMergeExecutionState } from '../src/server/screenplay-pipeline/merge-execution-state.mjs';
import { ProjectControlAdapter } from '../src/ui/services/project-control-adapter.mjs';
import { handleScreenplayProjectApiRoute } from '../src/server/routes/api/screenplay-project-api-routes.mjs';

test('explicit retry archives the exhausted attempt once and replay cannot erase a later failure', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-explicit-merge-retry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(screenplayPipelinePaths(root).coreferenceMergeBlocks, { recursive: true });
  const binding = { blockId: 'block-001', operationId: 'merge-original', inputFingerprint: 'a'.repeat(64),
    errorCode: 'MERGE_CANDIDATE_DUPLICATED', errorMessage: '候选归属不守恒或类别不兼容' };
  let blocked;
  for (let index = 0; index < 6; index++) blocked = await attempts.recordMergeAttemptFailure(root, binding);
  const request = { blockId: binding.blockId, operationId: 'manual-retry-one', expectedAttemptHash: jsonSha256(blocked) };
  await assert.rejects(attempts.archiveBlockedMergeAttempt(root, { ...request, expectedAttemptHash: 'f'.repeat(64) }),
    { code: 'MERGE_RETRY_SOURCE_CHANGED' });
  const archived = await attempts.archiveBlockedMergeAttempt(root, request);
  assert.equal(archived.replayed, false);
  assert.deepEqual(archived.attempt, blocked);
  assert.equal((await attempts.readMergeAttemptState(root, binding.blockId)).failureLimit, 7);
  const next = await attempts.recordMergeAttemptFailure(root, binding);
  const replayed = await attempts.archiveBlockedMergeAttempt(root, request);
  assert.equal(replayed.replayed, true);
  assert.deepEqual(replayed.attempt, blocked);
  assert.deepEqual(await attempts.readMergeAttemptState(root, binding.blockId), next);
  assert.equal(next.status, 'blocked', 'one failed manual attempt immediately stops the outer merge');
  const secondRequest = { ...request, operationId: 'manual-retry-two', expectedAttemptHash: jsonSha256(next) };
  await attempts.archiveBlockedMergeAttempt(root, secondRequest);
  const secondGrant = await attempts.readMergeAttemptState(root, binding.blockId);
  assert.equal(secondGrant.failureLimit, 8);
  assert.equal(secondGrant.attempts, 7);
  await attempts.archiveBlockedMergeAttempt(root, secondRequest);
  assert.deepEqual(await attempts.readMergeAttemptState(root, binding.blockId), secondGrant);
  await assert.rejects(attempts.archiveBlockedMergeAttempt(root, { ...request, blockId: '../block-001' }));
  await assert.rejects(attempts.archiveBlockedMergeAttempt(root, { ...request, operationId: '../retry' }));
});

test('window adapter and API forward the explicit block and failure revision to the retry authority', async () => {
  const input = { projectId: 'project-test', blockId: 'block-001', operationId: 'retry-from-window', expectedAttemptHash: 'b'.repeat(64) };
  let called = 0;
  const adapter = new ProjectControlAdapter({ bridge: null, fetchImpl: async (pathname, init) => {
    assert.equal(pathname, '/api/projects/project-test/screenplay-pipeline/retry-merge');
    const response = {};
    const handled = await handleScreenplayProjectApiRoute({ pathname, request: { method: init.method, body: JSON.parse(init.body) }, response,
      services: { ensureReady: async () => {}, projectIndex: { resolveProject: async (id) => assert.equal(id, input.projectId) },
        screenplayPipelineSupervisor: { retryBlockedMerge: async (request) => {
          called++; assert.deepEqual(request, input);
          return { projectId: input.projectId, blockId: input.blockId, status: 'retry_ready', replayed: false, previousAttempts: 3 };
        } } },
      context: { requireMethod: (request, ...methods) => assert.ok(methods.includes(request.method)),
        readJsonBody: async (request) => request.body,
        exactRequestKeys: (value, keys) => { assert.deepEqual(Object.keys(value).sort(), [...keys].sort()); return value; },
        sendJson: (target, status, body) => Object.assign(target, { status, body }), serviceHttpError: (error) => error } });
    assert.equal(handled, true);
    return new Response(JSON.stringify(response.body), { status: response.status, headers: { 'content-type': 'application/json' } });
  } });
  const result = await adapter.retryScreenplayMerge(input);
  assert.equal(result.previousAttempts, 3);
  assert.equal(called, 1);
});

test('retry refuses damaged or redirected history while preserving the exhausted attempt', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-merge-retry-history-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = screenplayPipelinePaths(root).coreferenceMergeBlocks;
  await mkdir(folder, { recursive: true });
  const binding = { blockId: 'block-001', operationId: 'original', inputFingerprint: 'a'.repeat(64),
    errorCode: 'MERGE_OPERATIONS_INVALID', errorMessage: '无效输出' };
  let blocked;
  for (let index = 0; index < 6; index++) blocked = await attempts.recordMergeAttemptFailure(root, binding);
  const request = { blockId: binding.blockId, operationId: 'retry-history', expectedAttemptHash: jsonSha256(blocked) };
  const history = join(folder, 'retry-history');
  await mkdir(history);
  const archive = join(history, `${jsonSha256(request.operationId)}.json`);
  await writeFile(archive, '{damaged');
  await assert.rejects(attempts.archiveBlockedMergeAttempt(root, request), { code: 'MERGE_ATTEMPT_STATE_INVALID' });
  assert.equal(await readFile(archive, 'utf8'), '{damaged');
  assert.deepEqual(await attempts.readMergeAttemptState(root, binding.blockId), blocked);
  await rm(archive);
  await rm(history, { recursive: true });
  const other = join(root, 'unrelated-history');
  await mkdir(other);
  await symlink(other, history, 'junction');
  await assert.rejects(attempts.archiveBlockedMergeAttempt(root, request), { code: 'UNSAFE_REPARSE_POINT' });
  assert.deepEqual(await attempts.readMergeAttemptState(root, binding.blockId), blocked);
});

test('public retry resumes native extraction results without re-extracting committed candidates', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-public-merge-retry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const engineRoot = join(root, 'engine');
  await installScreenplayAgentPromptFixtures(engineRoot);
  const workspace = createSoftwareWorkspace({ softwareRoot: join(root, 'software'), engineRoot });
  let badOutput = true;
  let extractionCalls = 0;
  let mergeCalls = 0;
  const supervisor = createScreenplayPipelineSupervisor({ workspace,
    runEpisodeSession: nativeSessionFixture(task => task.category === 'narrative' ? { narrativeEvents: [] }
      : { entities: task.category === 'people' ? [{ name: '林舟', category: 'characters', subjectKind: 'individual', aliases: [],
        evidence: [], visualForms: [{ proposedName: '林舟', scriptSetting: '', visualDescription: '', scriptSettingEvidence: [],
          evidence: [], occurrenceFacts: [{ sceneIndex: 1, text: '林舟等车。' }] }] }] : [] }, () => { extractionCalls++; }),
    runMergeTurn: async (input) => {
      if (input.phase === 'association_coverage') return coverageAnswerFixture(input);
      if (input.forms) return { assessments: input.forms.map((form) => ({ formId: form.formId,
        status: 'assessed', level: 'general', reason: '测试仅验证归并恢复', tags: [], focus: '', evidenceIds: form.evidenceIds })),
        links: [], requestedSceneIds: [] };
      mergeCalls++;
      return resolutionAnswerFixture(input, input => ({ operations: badOutput ? [] : input.candidates
        .map((item) => ({ type: 'group', category: item.category, candidateIds: [item.candidateId],
          referenceCandidateId: item.candidateId, reviewReasons: [], inputFingerprint: input.inputFingerprint,
          rulesFingerprint: input.rulesFingerprint ?? input.rules.fingerprint,
          identityCandidateId: item.candidateId, decision: 'new', entityId: '', visualId: '', visualVersion: 0 })) }));
    } });
  const created = await supervisor.createProject({ displayName: '显式归并重试',
    screenplay: { filename: 'retry.txt', buffer: Buffer.from('第一集\n第1场 车站\n林舟等车。') } });
  const projectId = created.projectId;
  const frozen = await supervisor.start({ projectId });
  const candidates = await supervisor.extractEpisode({ projectId, episodeIndex: 1, operationId: 'extract-once' });
  const original = { projectId, operationId: 'merge-original', expectedPredecessor: null,
    expectedRunFence: frozen.mergeBlocks[0].runFence };
  await assert.rejects(supervisor.mergeFirstBlock(original), { code: 'MERGE_BLOCK_BLOCKED' });
  assert.equal(mergeCalls, 6);
  const block = (await supervisor.getStatus({ projectId })).mergeBlocks[0];
  assert.equal(block.canRetry, true);
  const request = { projectId, blockId: block.blockId, operationId: 'explicit-retry', expectedAttemptHash: block.attemptRevision };
  await assert.rejects(supervisor.retryBlockedMerge({ ...request, expectedAttemptHash: 'f'.repeat(64) }),
    { code: 'MERGE_RETRY_SOURCE_CHANGED' });
  const projectRoot = (await workspace.getProject(projectId)).projectRoot;
  const { document } = await readScreenplayPipelineState(projectRoot, projectId);
  const blocks = await readMergeBlocks(projectRoot, document);
  const admission = await admitScreenplayCall(projectRoot, document, blocks,
    { kind: 'review', key: 'active-check', operationId: 'active-review-check' });
  await assert.rejects(supervisor.retryBlockedMerge(request), { code: 'MERGE_RETRY_BUSY' });
  await settleScreenplayCall(projectRoot, document, blocks, admission);
  const failed = await attempts.readMergeAttemptState(projectRoot, block.blockId);
  const executionBinding = { blockId: block.blockId, operationId: failed.operationId,
    inputFingerprint: failed.inputFingerprint, runFence: original.expectedRunFence };
  const claim = await recordMergeClaim(projectRoot, executionBinding, 3);
  await recordMergeTurnStart(projectRoot, executionBinding, claim);
  await assert.rejects(supervisor.retryBlockedMerge(request), { code: 'MERGE_RETRY_EXECUTION_UNSETTLED' });
  await clearMergeExecutionState(projectRoot, block.blockId);
  const changed = { ...failed, inputFingerprint: 'e'.repeat(64) };
  const attemptPath = join(screenplayPipelinePaths(projectRoot).coreferenceMergeBlocks, `${block.blockId}-attempts.json`);
  await writeFile(attemptPath, JSON.stringify(changed));
  await assert.rejects(supervisor.retryBlockedMerge({ ...request, expectedAttemptHash: jsonSha256(changed) }),
    { code: 'MERGE_RETRY_SOURCE_CHANGED' });
  await writeFile(attemptPath, JSON.stringify(failed));
  await supervisor.pause({ projectId, operationId: 'pause-before-retry' });
  const continued = await supervisor.continue({ projectId, operationId: 'continue-before-retry' });
  original.expectedRunFence = continued.run.runFence;
  const accepted = await supervisor.retryBlockedMerge(request);
  assert.equal(accepted.previousAttempts, 1);
  assert.equal(accepted.replayed, false);
  badOutput = false;
  assert.equal((await supervisor.mergeFirstBlock(original)).status, 'committed');
  assert.equal(extractionCalls, 4);
  assert.equal(mergeCalls, 7);
  assert.equal((await supervisor.retryBlockedMerge(request)).replayed, true);
  const unchanged = await supervisor.extractEpisode({ projectId, episodeIndex: 1, operationId: 'extract-once' });
  assert.deepEqual(unchanged, candidates);
  assert.equal(extractionCalls, 4);
  await supervisor.cancel({ projectId, operationId: 'cancel-after-test' });
  await assert.rejects(supervisor.retryBlockedMerge({ ...request, operationId: 'retry-cancelled' }), { code: 'MERGE_RETRY_BUSY' });
});
