import test from 'node:test';
import { protagonistFixture } from './fixtures/directory-protagonists.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSoftwareWorkspace } from '../src/server/software-workspace.mjs';
import { createScreenplayPipelineSupervisor } from '../src/server/screenplay-pipeline-supervisor.mjs';
import { installScreenplayAgentPromptFixtures } from './fixtures/screenplay-agent-prompts.mjs';
import { createScreenplayCodexTurnPorts } from '../src/server/screenplay-codex-turn-ports.mjs';
import { episodeCandidateOutputSchema } from '../src/server/screenplay-pipeline/episode-candidate-schema.mjs';
import { episodeCrossCheckSchema } from '../src/server/screenplay-pipeline/episode-asset-directory.mjs';
import { readProductionWorkbenchSource } from '../src/server/production-workbench-service.mjs';

for (const interruptedAt of [null, 'before_episode_publication', 'after_episode_publication']) test(`one episode publishes assets without a narrative turn; interruption=${interruptedAt}`, { timeout: 15000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ka-linked-episode-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const engineRoot = join(root, 'engine');
  await installScreenplayAgentPromptFixtures(engineRoot);
  await writeFile(join(engineRoot, 'assets', 'catalog.json'), '{}');
  const workspace = createSoftwareWorkspace({ softwareRoot: join(root, 'software'), engineRoot });
  const phases = [];
  let interrupted = false;
  const supervisor = createScreenplayPipelineSupervisor({ workspace, categoryPipelines: false, episodeMaybeFault: async point => {
    if (point === interruptedAt && !interrupted) { interrupted = true; throw new Error('simulated process loss'); }
  }, runEpisodeSession: async input => {
    if (input.phase === 'protagonists') return protagonistFixture(input);
    phases.push(input.phase);
    if (input.phase === 'review') {
      assert.equal(input.retainedResults.length, 3);
      assert.equal((await supervisor.getStatus({ projectId })).assetDirectory, null);
      return { results: [], review: { findings: [] }, parentError: null,
        reviewIdentity: { threadId: 'parent', turnId: 'check-1' } };
    }
    assert.equal(input.phase, 'extract');
    assert.deepEqual(input.tasks.map(task => task.category), ['people', 'scene_props', 'creatures']);
    const results = [];
    for (const task of [...input.tasks].reverse()) {
      const quote = { sceneIndex: 1, text: '小明穿蓝衣走进房间。' };
      const output = { episodeIndex: 1, category: task.category, sourceFingerprint: input.sourceFingerprint,
        ...(task.category === 'narrative' ? { narrativeEvents: [{ summary: '小明进入房间', participants: [], evidence: [quote] }] }
          : { entities: task.category === 'people' ? [{ name: '小明', revision: null, existingEntityId: null, category: 'characters', subjectKind: 'individual',
            aliases: [], identityFacts: [], relationships: [], evidence: [quote], visualForms: [{ proposedName: '蓝衣', existingVisualId: null,
              visualScope: { basis: 'observation', appliesTo: [quote], temporaryStates: [] }, scriptSetting: quote.text, visualDescription: quote.text, scriptSettingEvidence: [quote], evidence: [quote], occurrenceFacts: [quote] }] }] : [] }) };
      const response = { category: task.category, output, toolCalls: [], threadId: task.category, turnId: 'turn-1' };
      await input.onChildResult(response);
      results.push(response);
    }
    return { results, parentError: null };
  } });
  const { projectId } = await supervisor.createProject({ displayName: 'linked episode', screenplay: {
    filename: 'one.txt', buffer: Buffer.from('第1集\n1-1 日 内 房间\n小明穿蓝衣走进房间。') } });
  await supervisor.start({ projectId });
  const started = await supervisor.getStatus({ projectId });
  assert.deepEqual(started.mergeBlocks ?? [], []);
  if (interruptedAt) {
    await assert.rejects(supervisor.runScheduler({ projectId, operationId: 'linked-one' }), /simulated process loss/);
    const partial = await supervisor.getStatus({ projectId });
    assert.equal(Boolean(partial.assetDirectory), interruptedAt === 'after_episode_publication');
    if (partial.assetDirectory) assert.equal(partial.assetDirectory.narrativeEvents.length, 0);
  }
  await supervisor.runScheduler({ projectId, operationId: 'linked-recovered' });
  const result = await supervisor.getStatus({ projectId });
  assert.deepEqual(phases, ['extract', 'review']);
  assert.equal(result.assetDirectory.entities.length, 1);
  assert.equal(result.assetDirectory.visuals.length, 1);
  assert.equal(result.assetDirectory.visuals[0].assetName, '小明【蓝衣】');
  assert.deepEqual(result.assetDirectory.narrativeEvents, []);
  assert.equal(result.assetDirectory.committedEpisodes, 1);
  await supervisor.runScheduler({ projectId, operationId: 'linked-again' });
  assert.deepEqual(phases, ['extract', 'review']);
  const review = await supervisor.startReview({ projectId });
  assert.equal(review.draft.assets[0].assetName, '小明【蓝衣】');
  assert.equal(review.sourceRevision.directoryHash, result.assetDirectory.revision);
  const renamed = await supervisor.applyReviewCommand({ projectId, sourceRevision: review.draft.reference,
    operationId: 'manual-rename', command: { type: 'rename', draftAssetId: review.draft.assets[0].draftAssetId, assetName: '小明【蓝色常服】' } });
  assert.equal(renamed.draft.assets[0].assetName, '小明【蓝色常服】');
  const undone = await supervisor.undoReview({ projectId, sourceRevision: renamed.draft.reference, operationId: 'manual-undo' });
  assert.equal(undone.draft.assets[0].assetName, '小明【蓝衣】');
  assert.equal(result.directoryImportance.assessment.visuals[result.assetDirectory.visuals[0].visualId].source, 'program');
  await supervisor.applyReviewCommand({ projectId, sourceRevision: undone.draft.reference, operationId: 'manual-protagonists', command: {
    type: 'set_protagonists', selectedEntityIds: [result.assetDirectory.entities[0].entityId], expectedRevision: result.directoryImportance.selection.revision } });
  await supervisor.runScheduler({ projectId, operationId: 'after-manual-protagonists' });
  assert.equal((await supervisor.getStatus({ projectId })).directoryImportance.selection.source, 'manual');
  const workbench = await readProductionWorkbenchSource(await workspace.getProject(projectId));
  assert.equal(workbench.analysisReady, true);
  assert.equal(workbench.assets[0].importance.source, 'program');
  assert.equal(workbench.assets[0].importance.computation.visualEpisodes, 1);
  assert.equal(workbench.assets[0].assetName, '小明【蓝衣】');
});

test('the production episode port dispatches structured category turns and a separate parent without model-created children', async () => {
  const starts = [], turns = new Map(), saved = {};
  let sequence = 0;
  const client = {
    startThread: async options => { starts.push(options); return { thread: { id: `thread-${++sequence}` } }; },
    startTurn: async ({ threadId, outputSchema }) => {
      const output = outputSchema.properties.findings ? { findings: [] }
        : outputSchema.properties.narrativeEvents ? { narrativeEvents: [] } : { entities: [] };
      if (outputSchema.properties.directoryRequest) output.directoryRequest = null;
      if (outputSchema.properties.quotePool) output.quotePool = [];
      const turn = { id: `turn-${threadId}`, status: 'completed', items: [{ type: 'agentMessage', text: JSON.stringify(output) }] };
      turns.set(threadId, turn); return { turn };
    },
    readThread: async id => ({ thread: { id, turns: [turns.get(id)] } }),
    subscribeNotifications: () => () => {}
  };
  const ports = createScreenplayCodexTurnPorts({ workingDirectory: process.cwd(), withAppServerClient: operation => operation(client) });
  const received = [];
  const input = { projectId: 'project', episode: { text: '本集原文' }, session: { requests: saved },
    authorizeDispatch: async () => {}, recordRequest: async (key, request) => { saved[key] = request; },
    recordInvocationIdentity: async () => {}, onChildResult: async result => received.push(result),
    tasks: ['people', 'scene_props', 'creatures'].map(category => ({ category, execute: true, attempt: 1,
      prompt: '按 schema 提交本集资料', instruction: null,
      outputSchema: episodeCandidateOutputSchema({ episodeIndex: 1, category, sourceFingerprint: 'f'.repeat(64), version: 15 }) })) };
  const extraction = await ports.runEpisodeSession({ ...input, phase: 'extract' });
  assert.deepEqual(extraction.results.filter(result => result.error), []);
  assert.equal(received.length, 3);
  assert.equal(starts.length, 3);
  const review = await ports.runEpisodeSession({ ...input, phase: 'review', reviewAttempt: 1,
    prompt: '只检查遗漏', retainedResults: received.map(({ category, output }) => ({ category, output })), outputSchema: episodeCrossCheckSchema });
  assert.deepEqual(review.review, { findings: [] });
  assert.equal(starts.length, 4);
  assert.ok(starts.every(options => options.config.agents.enabled === false));
  assert.equal(saved.review.status, 'completed');
});

for (const mode of ['reuse', 'new_visual', 'same_name', 'foreign_reference', 'late_name', 'manual_before_next']) test(`the next episode links the committed directory: ${mode}`, { timeout: 15000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ka-linked-sequence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const engineRoot = join(root, 'engine');
  await installScreenplayAgentPromptFixtures(engineRoot);
  await writeFile(join(engineRoot, 'assets', 'catalog.json'), '{}');
  const workspace = createSoftwareWorkspace({ softwareRoot: join(root, 'software'), engineRoot });
  const observed = [];
  const supervisor = createScreenplayPipelineSupervisor({ workspace, categoryPipelines: false, runEpisodeSession: async input => {
    if (input.phase === 'protagonists') return protagonistFixture(input);
    observed.push({ episode: input.episodeIndex, phase: input.phase, directory: input.directory });
    if (input.phase === 'review') return { results: [], review: { findings: [] },
      reviewIdentity: { threadId: `review-${input.episodeIndex}`, turnId: 'review' }, parentError: null };
    if (mode === 'manual_before_next' && input.episodeIndex === 2) {
      const review = await supervisor.startReview({ projectId });
      await supervisor.applyReviewCommand({ projectId, sourceRevision: review.draft.reference,
        operationId: 'manual-before-next', command: { type: 'rename', draftAssetId: review.draft.assets[0].draftAssetId, assetName: '人工名称' } });
    }
    const results = [];
    for (const task of input.tasks.filter(task => task.execute)) {
      const quote = { sceneIndex: input.episode.scenes[0].sceneIndex, text: '小明穿蓝衣走进房间。' };
      const entity = { name: '小明', revision: null, existingEntityId: mode === 'same_name' ? null : mode === 'foreign_reference' && input.episodeIndex === 2 ? 'missing-entity' : input.directory?.entities[0]?.entityId ?? null,
        category: 'characters', subjectKind: 'individual', aliases: [], identityFacts: [], relationships: [], evidence: [quote],
        visualForms: [{ proposedName: '蓝衣', existingVisualId: ['new_visual', 'same_name'].includes(mode) ? null : input.directory?.visuals[0]?.visualId ?? null,
          visualScope: { basis: 'observation', appliesTo: [quote], temporaryStates: [] }, scriptSetting: quote.text, visualDescription: quote.text, scriptSettingEvidence: [quote], evidence: [quote], occurrenceFacts: [quote] }] };
      if (mode === 'late_name') {
        entity.identityFacts = [{ statement: '小明', qualification: '自称', existingFactId: input.directory?.entities[0]?.identityFacts[0]?.factId ?? null, evidence: [quote] }];
        if (input.episodeIndex === 2) entity.revision = { canonicalName: '小明', mergeEntityIds: [], moveCandidateIds: [], evidence: [quote] };
      }
      const output = { episodeIndex: input.episodeIndex, category: task.category, sourceFingerprint: input.sourceFingerprint,
        ...(task.category === 'narrative' ? { narrativeEvents: [] } : { entities: task.category === 'people' ? [entity] : [] }) };
      const response = { category: task.category, output, toolCalls: [], threadId: `${task.category}-${input.episodeIndex}-${task.attempt}`, turnId: 'turn' };
      await input.onChildResult(response); results.push(response);
    }
    return { results, parentError: null };
  } });
  const { projectId } = await supervisor.createProject({ displayName: 'sequential', screenplay: { filename: 'two.txt',
    buffer: Buffer.from('第1集\n1-1 日 内 房间\n小明穿蓝衣走进房间。\n第2集\n2-1 日 内 房间\n小明穿蓝衣走进房间。') } });
  await supervisor.start({ projectId });
  await supervisor.runScheduler({ projectId, operationId: 'sequential' });
  const status = await supervisor.getStatus({ projectId });
  if (mode === 'foreign_reference') {
    assert.equal(status.assetDirectory.committedEpisodes, 1);
    assert.equal(status.episodeExtractions[1].status, 'waiting_user_disposition');
    assert.equal(observed.filter(item => item.episode === 2 && item.phase === 'review').length, 0);
    return;
  }
  assert.equal(status.assetDirectory?.committedEpisodes, 2);
  assert.deepEqual(observed.map(item => [item.episode, item.phase]), [[1, 'extract'], [1, 'review'], [2, 'extract'], [2, 'review']]);
  assert.equal(observed[2].directory.committedEpisodes, 1);
  assert.equal(status.assetDirectory.entities.length, mode === 'same_name' ? 2 : 1);
  assert.equal(status.assetDirectory.visuals.length, ['new_visual', 'same_name'].includes(mode) ? 2 : 1);
  assert.equal(status.assetDirectory.visuals[0].occurrenceFacts.length, ['reuse', 'late_name', 'manual_before_next'].includes(mode) ? 2 : 1);
  assert.equal(status.assetDirectory.visuals[0].entityId, observed[2].directory.entities[0].entityId);
  if (mode === 'late_name') {
    assert.equal(status.assetDirectory.entities[0].identityFacts.length, 1);
    assert.equal(status.assetDirectory.entities[0].identityFacts[0].evidence.length, 2);
    assert.equal(status.assetDirectory.revisions.length, 1);
  }
  if (mode === 'manual_before_next') {
    const review = await supervisor.startReview({ projectId });
    assert.equal(review.draft.assets[0].assetName, '人工名称');
    assert.equal(review.draft.assets[0].candidateIds.length, 2);
    assert.equal(review.unresolvedCases.length, 0);
    assert.equal(review.sourceRevision.directoryHash, status.assetDirectory.revision);
  }
});
