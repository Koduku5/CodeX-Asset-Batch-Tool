import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createSoftwareWorkspace } from '../src/server/software-workspace.mjs';
import { createScreenplayPipelineSupervisor } from '../src/server/screenplay-pipeline-supervisor.mjs';
import { createCategoryEpisodeExecutor } from '../src/server/screenplay-pipeline/category-episode-execution.mjs';
import { createEpisodeExtractionState, readEpisodeExtractionState, transitionEpisodeAggregateState,
  writeEpisodeExtractionState } from '../src/server/screenplay-pipeline/episode-extraction-state.mjs';
import { scheduledEpisodeOperationId } from '../src/server/screenplay-pipeline/scheduler-coordinator-support.mjs';
import { installScreenplayAgentPromptFixtures } from './fixtures/screenplay-agent-prompts.mjs';
import { protagonistFixture } from './fixtures/directory-protagonists.mjs';

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

test('category episode executor saves once and reuses the saved result', async t => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'ka-category-episode-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const normalizedText = '第1集\n第1场 大厅\n未出现生物。';
  const endByte = Buffer.byteLength(normalizedText);
  const episode = { episodeIndex: 1, originalLabel: '第1集', sourceSpan: { startByte: 0, endByte },
    scenes: [{ sceneIndex: 1, originalLabel: '第1场 大厅', sourceSpan: { startByte: 0, endByte } }] };
  const document = { normalizedText, sourceFingerprint: 'a'.repeat(64), episodes: [episode] };
  const update = async (episodeIndex, operation) => {
    let state = await readEpisodeExtractionState(projectRoot, episodeIndex, document);
    state ??= createEpisodeExtractionState({ document, episodeIndex,
      operationId: scheduledEpisodeOperationId(document, episodeIndex) });
    state = operation(state);
    const blocked = state.categories.some(entry => entry.status === 'exhausted');
    const unknown = state.categories.some(entry => entry.status === 'reconciling_outcome');
    transitionEpisodeAggregateState(state, { status: blocked ? 'waiting_retry' : unknown ? 'reconciling_outcome' : 'running' });
    return writeEpisodeExtractionState(projectRoot, state, document);
  };
  let calls = 0;
  const execute = createCategoryEpisodeExecutor({ projectRoot, projectId: 'direct-test', document, snapshot: null, update,
    authorize: async () => {}, recordInvocationIdentity: async () => {}, runEpisodeSession: async input => {
      calls++;
      const response = { category: 'creatures', threadId: 'direct-thread', turnId: 'direct-turn', toolCalls: [],
        output: { episodeIndex: 1, category: 'creatures', sourceFingerprint: document.sourceFingerprint, entities: [] } };
      await input.onChildResult(response);
      return { results: [response] };
    } });
  const first = await execute({ episode, category: 'creatures', directory: null });
  assert.equal(first.state.categories.find(entry => entry.category === 'creatures').status, 'succeeded');
  assert.equal(first.alreadySaved, false);
  const replay = await execute({ episode, category: 'creatures', directory: null });
  assert.equal(replay.alreadySaved, true);
  assert.equal(calls, 1, 'a saved category episode must not dispatch a second model request');
});

for (const mode of ['configuration_failure', 'publication_cancel', 'publication_overlap', 'overlap', 'failure', 'unknown', 'restart', 'missing_scene', 'stale_identity', 'pause', 'cancel', 'cancel_restart', 'local_repair', 'local_needs_review', 'partial_edit']) test(`independent category pipelines: ${mode}`, { timeout: 30000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ka-category-lanes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const engineRoot = join(root, 'engine');
  await installScreenplayAgentPromptFixtures(engineRoot);
  await writeFile(join(engineRoot, 'assets', 'catalog.json'), '{}');
  const workspace = createSoftwareWorkspace({ softwareRoot: join(root, 'software'), engineRoot });
  const fastDone = deferred(), slowStarted = deferred(), releaseSlow = deferred();
  const publicationHeld = deferred(), releasePublication = deferred();
  let heldPublication = false, progressedWhilePublishing = false, chainValidations = 0;
  let categoryPublications = 0;
  const calls = [], seen = new Map();
  let blocked = mode !== 'restart', crash = mode === 'restart';
  let published = 0, earlyReview, editFailure;
  const firstPublished = deferred(), secondPublished = deferred(), releaseSecond = deferred(), releaseThird = deferred();
  const runEpisodeSession = async input => {
    if (input.phase === 'protagonists') return protagonistFixture(input);
    assert.equal(input.phase, 'extract', 'no default parent review or directed round');
    assert.equal(input.tasks.length, 1);
    const task = input.tasks[0], index = input.episodeIndex;
    if (mode === 'partial_edit' && task.category === 'scenes') {
      if (index === 2) await releaseSecond.promise;
      if (index === 3) await releaseThird.promise;
    }
    calls.push(`${task.category}:${index}`);
    assert.ok((input.directory?.assertions ?? []).every(candidate => candidate.episodeIndex < index));
    const allowed = task.category === 'people' ? ['characters', 'extras'] : ['scenes', 'props'].includes(task.category) ? [task.category] : ['creatures'];
    assert.ok((input.directory?.entities ?? []).every(entity => allowed.includes(entity.category)));
    if (task.category === 'scenes' && index === 1 && blocked) {
      slowStarted.resolve();
      if (['overlap', 'pause', 'cancel', 'cancel_restart'].includes(mode)) await releaseSlow.promise;
      if (mode === 'unknown') throw Object.assign(new Error('原调用终态未知'), { outcomeUnknown: true, code: 'TEST_UNKNOWN' });
      if (mode === 'failure') return { results: [{ category: task.category, error: { code: 'MODEL_UNAVAILABLE', message: 'failure' } }] };
      if (mode === 'configuration_failure') return { results: [{ category: task.category,
        error: { code: 'unsupported_value', message: 'minimal is not supported with gpt-6-astra' } }] };
    }
    const quote = { sceneIndex: index, text: '小明走入大厅。' };
    const category = task.category === 'people' ? 'characters' : task.category;
    const entity = { name: category === 'characters' ? '小明' : category === 'scenes' ? '大厅' : '手机',
      ...(category === 'characters' ? { category } : {}),
      ...(category === 'characters' ? { subjectKind: 'individual', identityFacts: [], relationships: [] } : {}),
      aliases: [], revision: null, existingEntityId: input.directory?.entities[0]?.entityId ?? null, evidence: [quote],
      visualForms: [{ proposedName: category === 'characters' ? '默认造型' : category === 'scenes' ? '大厅【内景】' : '手机',
        existingVisualId: input.directory?.visuals[0]?.visualId ?? null, scriptSetting: '', visualDescription: '',
        scriptSettingEvidence: [], evidence: [], occurrenceFacts: [quote],
        visualScope: { basis: 'observation', appliesTo: [quote], temporaryStates: [] } }] };
    const output = { episodeIndex: index, category: task.category, sourceFingerprint: input.sourceFingerprint,
      entities: task.category === 'creatures' || ['missing_scene', 'stale_identity'].includes(mode) && task.category === 'scenes' ? [] : [entity] };
    if (mode === 'local_needs_review' && task.category === 'scenes' && index === 1) {
      if (task.attempt === 1) entity.visualForms[0].visualDescription = '无依据的桌椅';
      else {
        assert.equal(task.attempt, 2, 'needs_review must not spend all six attempts repeating the same question');
        assert.ok(task.repair);
        const response = { category: task.category, threadId: 'local-review', turnId: 'two', toolCalls: [],
          error: { code: 'EPISODE_LOCAL_REPAIR_NEEDS_REVIEW', message: '无法确认该造型适用位置' } };
        await input.onChildResult(response);
        return { results: [response] };
      }
    }
    if (mode === 'local_repair' && task.category === 'people' && index === 1) {
      if (task.attempt === 1) entity.visualForms[0].visualDescription = '无原文的蓝衣';
      else {
        assert.deepEqual(task.repair.paths, ['/entities/0/visualForms/0/visualDescription', '/entities/0/visualForms/0/evidence']);
        assert.equal(task.repair.output.entities[0].visualForms[0].visualDescription, '无原文的蓝衣');
        assert.equal(task.repair.sourceIdentity.threadId, 'people-1-1');
      }
    }
    const response = { category: task.category, threadId: `${task.category}-${index}-${mode === 'stale_identity' ? 1 : task.attempt}`, turnId: 'one', output, toolCalls: [] };
    await input.onChildResult(response);
    seen.set(task.category, index);
    if (seen.get('people') === 3 && seen.get('props') === 3 && seen.get('creatures') === 3) fastDone.resolve();
    return { results: [response] };
  };
  const create = () => createScreenplayPipelineSupervisor({ workspace, runEpisodeSession,
    interruptProjectTurns: async ({ retiredCalls }) => retiredCalls.flatMap(call => call.turns.map(turn => ({
      status: 'terminal_reconciled', threadId: turn.threadId, turnId: turn.turnId, turnStatus: 'interrupted'
    }))),
    episodeMaybeFault: async point => {
      if (point === 'before_directory_chain_validation') chainValidations++;
      if (point === 'after_category_publication') categoryPublications++;
      if (['publication_overlap', 'publication_cancel'].includes(mode) && point === 'before_episode_publication' && !heldPublication) {
        heldPublication = true;
        publicationHeld.resolve();
        await releasePublication.promise;
      }
      if (crash && point === 'after_episode_publication') { crash = false; throw new Error('process loss'); }
      if (mode === 'partial_edit' && point === 'after_episode_publication') {
        published++;
        if (published === 1) firstPublished.resolve();
        if (published === 2) secondPublished.resolve();
      }
    } });
  let supervisor = create();
  const { projectId } = await supervisor.createProject({ displayName: mode, screenplay: { filename: 'three.txt',
    buffer: Buffer.from([1, 2, 3].map(index => `第${index}集\n${index}-1 日 内 大厅\n小明走入大厅。`).join('\n')) } });
  await supervisor.start({ projectId });
  const running = supervisor.runScheduler({ projectId, operationId: 'lanes' });
  if (mode === 'publication_cancel') {
    await publicationHeld.promise;
    try { await supervisor.cancel({ projectId, operationId: 'cancel-held-publication' }); }
    finally { releasePublication.resolve(); }
    await running;
    const stopped = await supervisor.getStatus({ projectId });
    assert.equal(stopped.run.lifecycle, 'cancelled');
    assert.equal(stopped.assetDirectory, null, 'the held publisher must not publish after cancellation');
    assert.equal(stopped.run.activeCalls.length, 0);
    return;
  }
  if (mode === 'publication_overlap') {
    await publicationHeld.promise;
    let timer;
    progressedWhilePublishing = await Promise.race([fastDone.promise.then(() => true),
      new Promise(resolve => { timer = setTimeout(() => resolve(false), 3000); })]);
    clearTimeout(timer);
    releasePublication.resolve();
  }
  if (mode === 'partial_edit') {
    await firstPublished.promise;
    earlyReview = await supervisor.startReview({ projectId });
    releaseSecond.resolve();
    await secondPublished.promise;
    try {
      const result = await supervisor.applyReviewCommand({ projectId, sourceRevision: earlyReview.draft.reference,
        operationId: 'edit-while-episodes-advance', command: { type: 'rename', draftAssetId: earlyReview.draft.assets[0].draftAssetId, assetName: '人工核对名称' } });
      assert.ok(result.draft.assets.some(asset => asset.assetName === '人工核对名称'));
      assert.ok(result.draft.assets.some(asset => asset.candidateIds.some(id => id.includes('EP0002'))));
      const replay = await supervisor.applyReviewCommand({ projectId, sourceRevision: earlyReview.draft.reference,
        operationId: 'edit-while-episodes-advance', command: { type: 'rename', draftAssetId: earlyReview.draft.assets[0].draftAssetId, assetName: '人工核对名称' } });
      assert.deepEqual(replay.draft.reference, result.draft.reference);
      await assert.rejects(supervisor.applyReviewCommand({ projectId, sourceRevision: earlyReview.draft.reference,
        operationId: 'stale-user-edit', command: { type: 'delete', draftAssetId: earlyReview.draft.assets[0].draftAssetId } }));
      const removed = await supervisor.applyReviewCommand({ projectId, sourceRevision: result.draft.reference,
        operationId: 'delete-reviewed-item', command: { type: 'delete', draftAssetId: earlyReview.draft.assets[0].draftAssetId } });
      assert.ok(!removed.draft.assets.some(asset => asset.assetName === '人工核对名称'));
      const restored = await supervisor.undoReview({ projectId, sourceRevision: removed.draft.reference, operationId: 'undo-reviewed-deletion' });
      assert.deepEqual(restored.draft.assets, result.draft.assets);
    } catch (error) { editFailure = error; }
    finally { releaseThird.resolve(); }
  }
  if (['overlap', 'pause', 'cancel', 'cancel_restart'].includes(mode)) {
    await slowStarted.promise;
    await fastDone.promise;
    const partial = await supervisor.getStatus({ projectId });
    assert.deepEqual(partial.categoryProgress.map(lane => lane.completedEpisodes), [3, 0, 3, 3]);
    assert.equal(partial.assetDirectory, null);
    assert.equal(partial.categoryProgress[0].directory.entities.length, 1);
    assert.ok(!calls.includes('scenes:2'));
    if (mode === 'pause') await supervisor.pause({ projectId, operationId: 'pause-lanes' });
    if (['cancel', 'cancel_restart'].includes(mode)) {
      await supervisor.cancel({ projectId, operationId: 'cancel-lanes' });
    }
    releaseSlow.resolve();
  }
  if (mode === 'restart') await assert.rejects(running, /process loss/);
  else await running;
  if (mode === 'publication_overlap') assert.equal(progressedWhilePublishing, true,
    'a slow aggregate publication must not hold the lane state-write queue or prevent the next extraction');
  if (mode === 'publication_overlap') assert.equal(chainValidations, 1, 'verify the existing chain once per admission, not once per lane completion');
  if (editFailure) throw editFailure;
  if (mode === 'restart') {
    const before = [...calls];
    const publicationsBeforeResume = categoryPublications;
    supervisor = create();
    await supervisor.runScheduler({ projectId, operationId: 'resume' });
    const resumedCalls = calls.slice(before.length);
    assert.ok(resumedCalls.every(call => !before.includes(call)), 'saved category results are never requested again');
    assert.equal(categoryPublications - publicationsBeforeResume, resumedCalls.length,
      'resume must rebuild only newly completed lane episodes, not replay saved history');
  }
  let status = await supervisor.getStatus({ projectId });
  if (mode === 'cancel_restart') {
    const before = [...calls];
    await supervisor.restart({ projectId, operationId: 'restart-from-scratch' });
    await supervisor.runScheduler({ projectId, operationId: 'restart-schedule' });
    assert.ok(calls.length > before.length, 'restart must dispatch a fresh extraction pass');
    for (const category of ['people', 'scenes', 'props', 'creatures']) {
      const expectedCalls = category === 'scenes' ? 4 : 6;
      assert.equal(calls.filter(call => call.startsWith(`${category}:`)).length, expectedCalls,
        `${category} must be extracted again after a from-scratch restart`);
    }
    assert.deepEqual((await supervisor.getStatus({ projectId })).categoryProgress.map(lane => lane.completedEpisodes), [3, 3, 3, 3]);
    return;
  }
  if (mode === 'cancel') {
    assert.equal(status.run.lifecycle, 'cancelled');
    assert.equal(status.assetDirectory, null);
    assert.deepEqual(status.categoryProgress ?? [], []);
    assert.deepEqual(status.extractions, []);
    assert.ok(!calls.includes('scenes:2'));
    return;
  }
  if (mode === 'pause') {
    assert.ok(!calls.includes('scenes:2'));
    await supervisor.continue({ projectId, operationId: 'continue-lanes' });
    await supervisor.runScheduler({ projectId, operationId: 'resume-lanes' });
    status = await supervisor.getStatus({ projectId });
    for (const category of ['people', 'props', 'creatures']) for (const index of [1, 2, 3]) {
      assert.equal(calls.filter(call => call === `${category}:${index}`).length, 1);
    }
  }
  if (mode === 'configuration_failure') assert.equal(calls.filter(call => call === 'scenes:1').length, 1,
    'a deterministic parameter rejection must stop after one attempt, not repeat six identical requests');
  const failed = ['configuration_failure', 'failure', 'unknown', 'missing_scene', 'stale_identity', 'local_needs_review'].includes(mode);
  assert.deepEqual(status.categoryProgress.map(lane => lane.completedEpisodes), [3, failed ? 0 : 3, 3, 3]);
  if (!failed) {
    assert.equal(status.assetDirectory.committedEpisodes, 3);
    assert.equal(status.assetDirectory.entities.length, 3);
    assert.deepEqual(status.extractions, [1, 2, 3].map(episodeIndex => ({
      episodeIndex, status: 'succeeded', sourceFingerprint: status.sourceFingerprint
    })), 'category status must not resend cumulative immutable receipt directories');
    assert.equal(status.analysisReady, true);
    const review = await supervisor.startReview({ projectId });
    assert.equal(review.draft.assets.length, 3);
    if (mode === 'partial_edit') assert.ok(review.draft.assets.some(asset => asset.assetName === '人工核对名称'));
  } else {
    assert.equal(status.assetDirectory, null);
    assert.equal(status.analysisReady, false);
    const before = calls.filter(call => !call.startsWith('scenes'));
    if (mode === 'unknown' || mode === 'failure') {
      blocked = false;
      if (mode === 'failure') await supervisor.retryCategoryFailures({ projectId, operationId: 'retry-failed-lane' });
      await supervisor.runScheduler({ projectId, operationId: 'recover-unknown' });
      status = await supervisor.getStatus({ projectId });
      assert.equal(status.assetDirectory.committedEpisodes, 3);
      assert.deepEqual(calls.filter(call => !call.startsWith('scenes')), before);
    }
  }
});
