import test from 'node:test';
import { protagonistFixture } from './fixtures/directory-protagonists.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSoftwareWorkspace } from '../src/server/software-workspace.mjs';
import { createScreenplayPipelineSupervisor } from '../src/server/screenplay-pipeline-supervisor.mjs';
import { installScreenplayAgentPromptFixtures } from './fixtures/screenplay-agent-prompts.mjs';
import { readScreenplayPipelineState } from '../src/server/screenplay-pipeline/state-store.mjs';
import { deriveScreenplayExecutionProjection } from '../src/server/workbench-snapshot/screenplay-execution.mjs';

const fixture = async (t, runEpisodeSession) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-linked-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const engineRoot = join(root, 'engine');
  await installScreenplayAgentPromptFixtures(engineRoot);
  await writeFile(join(engineRoot, 'assets', 'catalog.json'), '{}');
  const workspace = createSoftwareWorkspace({ softwareRoot: join(root, 'software'), engineRoot });
  const create = () => createScreenplayPipelineSupervisor({ workspace, categoryPipelines: false, runEpisodeSession: input => input.phase === 'protagonists' ? protagonistFixture(input) : runEpisodeSession(input) });
  const supervisor = create();
  const { projectId } = await supervisor.createProject({ displayName: 'recovery', screenplay: { filename: 'two.txt',
    buffer: Buffer.from('第1集\n1-1 日 内 房间\n小明站在门边。\n第2集\n2-1 夜 内 房间\n小明离开了。') } });
  await supervisor.start({ projectId });
  return { supervisor, projectId, workspace, restart: create };
};

test('window execution reflects a live linked episode without legacy merge plans', async t => {
  let f;
  let observed = false;
  f = await fixture(t, async input => {
    const project = await f.workspace.getProject(f.projectId);
    const { document } = await readScreenplayPipelineState(project.projectRoot, f.projectId);
    const projection = await deriveScreenplayExecutionProjection(project.projectRoot, document, {
      batch: { mode: 'idle' }, executionLockSource: { state: 'missing' },
      pendingSummary: { known: true, count: 0 }, screenplay: { known: true, count: 2 },
      pipelinePhaseInputs: { splitComplete: true }, readingStatus: 'in_progress'
    });
    assert.equal(projection.execution.liveness, 'live');
    assert.equal(projection.executionActive, true);
    assert.equal(projection.execution.stageId, 'analysis');
    observed = true;
    await f.supervisor.pause({ projectId: f.projectId, operationId: 'window-pause' });
    return { results: [], parentError: null };
  });
  await f.supervisor.runScheduler({ projectId: f.projectId, operationId: 'window-run' });
  assert.equal(observed, true);
});

const emptyResponse = (input, task) => ({ category: task.category,
  threadId: `${input.episodeIndex}-${task.category}-${task.attempt}`, turnId: 'turn', toolCalls: [],
  output: { episodeIndex: input.episodeIndex, sourceFingerprint: input.sourceFingerprint, category: task.category,
    ...(task.category === 'narrative' ? { narrativeEvents: [] } : { entities: [] }) } });

test('directed findings in different groups overlap while each group preserves correction order', { timeout: 15000 }, async t => {
  const quote = { sceneIndex: 1, text: '小明站在门边。' };
  const active = new Set(), started = [], finished = [];
  let peak = 0;
  const f = await fixture(t, async input => {
    if (input.phase === 'review') return { results: [], review: { findings: input.episodeIndex === 1
      ? ['people', 'scene_props', 'people'].map((category, i) => ({ id: `finding-${i}`, kind: 'omission', category,
        instruction: '核对本组遗漏', paths: ['/entities/-'], evidence: [quote] })) : [] },
      reviewIdentity: { threadId: `parent-${input.episodeIndex}`, turnId: 'review' }, parentError: null };
    if (input.phase === 'directed') {
      const { category, id } = input.finding;
      assert.equal(active.has(category), false, 'same-group patches must never race');
      if (id === 'finding-2') assert.ok(finished.includes('finding-0'));
      active.add(category); started.push(id); peak = Math.max(peak, active.size);
      await new Promise(resolve => setTimeout(resolve, 40));
      active.delete(category); finished.push(id);
      return { results: [], directed: { findingId: id, status: 'needs_review', reason: '保留具体核对项', patches: [], evidence: [quote] },
        directedIdentity: { threadId: id, turnId: 'directed' } };
    }
    const results = [];
    for (const task of input.tasks.filter(task => task.execute)) {
      const result = emptyResponse(input, task); await input.onChildResult(result); results.push(result);
    }
    return { results, parentError: null };
  });
  await f.supervisor.runScheduler({ projectId: f.projectId, operationId: 'parallel-directed' });
  const status = await f.supervisor.getStatus({ projectId: f.projectId });
  assert.equal(peak, 2);
  assert.equal(started.length, 3);
  assert.equal(status.assetDirectory.committedEpisodes, 2);
  assert.equal(status.assetDirectory.reviewCases.length, 3);
});

test('confirmed directed timeout stops without retrying or publishing a semantic placeholder', async t => {
  let directedCalls = 0;
  const quote = { sceneIndex: 1, text: '小明站在门边。' };
  const f = await fixture(t, async input => {
    if (input.phase === 'review') return { results: [], review: { findings: [{ id: 'slow', kind: 'omission', category: 'people',
      instruction: '核对', paths: ['/entities/-'], evidence: [quote] }] },
      reviewIdentity: { threadId: 'review', turnId: 'one' }, parentError: null };
    if (input.phase === 'directed') {
      directedCalls++;
      throw Object.assign(new Error('定向任务超时'), { code: 'SCREENPLAY_AGENT_TURN_TIMEOUT', outcomeUnknown: false });
    }
    const results = [];
    for (const task of input.tasks.filter(task => task.execute)) {
      const response = emptyResponse(input, task); await input.onChildResult(response); results.push(response);
    }
    return { results, parentError: null };
  });
  await f.supervisor.runScheduler({ projectId: f.projectId, operationId: 'timeout' });
  const status = await f.supervisor.getStatus({ projectId: f.projectId });
  assert.equal(directedCalls, 1);
  assert.equal(status.assetDirectory, null);
  assert.equal(status.episodeExtractions[0].status, 'waiting_user_disposition');
});

test('exhausted group blocks the next episode; one manual continue grants exactly one attempt and retains other groups', { timeout: 20000 }, async t => {
  const executions = [], reviews = [];
  let failing = true;
  const f = await fixture(t, async input => {
    if (input.phase === 'review') { reviews.push(input.episodeIndex); return { results: [], review: { findings: [] }, parentError: null,
      reviewIdentity: { threadId: `parent-${input.episodeIndex}`, turnId: 'review' } }; }
    const results = [];
    for (const task of input.tasks.filter(task => task.execute)) {
      executions.push([input.episodeIndex, task.category]);
      const response = emptyResponse(input, task);
      if (failing && task.category === 'scene_props') response.error = { code: 'MODEL_UNAVAILABLE', message: 'unavailable' };
      await input.onChildResult(response); results.push(response);
    }
    return { results, parentError: null };
  });
  await f.supervisor.runScheduler({ projectId: f.projectId, operationId: 'initial' });
  let status = await f.supervisor.getStatus({ projectId: f.projectId });
  assert.equal(status.episodeExtractions[0].status, 'waiting_user_disposition');
  assert.equal(status.assetDirectory, null);
  assert.equal(executions.filter(([, category]) => category === 'scene_props').length, 6);
  assert.equal(executions.filter(([, category]) => category === 'people').length, 1);
  assert.ok(executions.every(([episode]) => episode === 1));
  assert.deepEqual(reviews, []);
  await f.supervisor.retryExtraction({ projectId: f.projectId, operationId: 'one-more' });
  await f.supervisor.retryExtraction({ projectId: f.projectId, operationId: 'one-more' });
  await f.supervisor.runScheduler({ projectId: f.projectId, operationId: 'continued' });
  assert.equal(executions.filter(([, category]) => category === 'scene_props').length, 7);
  failing = false;
  const restarted = f.restart();
  await restarted.retryExtraction({ projectId: f.projectId, operationId: 'finish' });
  await restarted.runScheduler({ projectId: f.projectId, operationId: 'finish-run' });
  status = await restarted.getStatus({ projectId: f.projectId });
  assert.equal(status.assetDirectory.committedEpisodes, 2);
  assert.deepEqual(reviews, [1, 2]);
  assert.equal(executions.filter(([episode, category]) => episode === 1 && category === 'people').length, 1);
});

test('pause between extraction and parent check persists successful groups and continues at the parent', { timeout: 20000 }, async t => {
  const phases = [];
  let pauseOnce = true;
  let f;
  f = await fixture(t, async input => {
    phases.push([input.episodeIndex, input.phase]);
    if (input.phase === 'review') return { results: [], review: { findings: [] }, parentError: null,
      reviewIdentity: { threadId: `parent-${input.episodeIndex}`, turnId: 'review' } };
    const results = [];
    for (const task of input.tasks.filter(task => task.execute)) {
      const response = emptyResponse(input, task);
      await input.onChildResult(response); results.push(response);
    }
    if (pauseOnce) { pauseOnce = false; await f.supervisor.pause({ projectId: f.projectId, operationId: 'pause' }); }
    return { results, parentError: null };
  });
  await f.supervisor.runScheduler({ projectId: f.projectId, operationId: 'pause-run' });
  assert.equal((await f.supervisor.getStatus({ projectId: f.projectId })).run.lifecycle, 'paused');
  assert.deepEqual(phases, [[1, 'extract']]);
  const restarted = f.restart();
  await restarted.continue({ projectId: f.projectId, operationId: 'continue' });
  await restarted.runScheduler({ projectId: f.projectId, operationId: 'resume-run' });
  assert.deepEqual(phases, [[1, 'extract'], [1, 'review'], [2, 'extract'], [2, 'review']]);
});

test('cancellation fences late category answers and leaves the directory unpublished', { timeout: 20000 }, async t => {
  let f;
  f = await fixture(t, async input => {
    const task = input.tasks.find(task => task.execute);
    const response = emptyResponse(input, task);
    await input.recordInvocationIdentity({ threadId: response.threadId, turnId: response.turnId });
    await f.supervisor.cancel({ projectId: f.projectId, operationId: 'cancel' });
    await input.onChildResult(response);
    assert.fail('late result must not cross a cancelled fence');
  });
  await f.supervisor.runScheduler({ projectId: f.projectId, operationId: 'cancel-run' });
  const status = await f.supervisor.getStatus({ projectId: f.projectId });
  assert.equal(status.run.lifecycle, 'cancelled');
  assert.equal(status.assetDirectory, null);
  assert.equal(status.episodeExtractions.length, 1);
});

for (const disposition of ['resolved', 'needs_review']) test(`one parent finding receives a directed answer: ${disposition}`, { timeout: 20000 }, async t => {
  const calls = [];
  const quote = { sceneIndex: 1, text: '小明站在门边。' };
  const f = await fixture(t, async input => {
    calls.push([input.episodeIndex, input.phase]);
    if (input.phase === 'review') return { results: [], review: { findings: input.episodeIndex === 1 ? [{
      id: 'missing-person', kind: 'omission', category: 'people', instruction: '核对门边人物',
      paths: ['/entities/-'], evidence: [quote] }] : [] },
      reviewIdentity: { threadId: `parent-${input.episodeIndex}`, turnId: 'review' }, parentError: null };
    if (input.phase === 'directed') {
      assert.equal(input.finding.id, 'missing-person');
      assert.equal(input.tasks.length, 1);
      assert.equal(input.tasks[0].category, 'people');
      return { results: [], directed: { findingId: 'missing-person', status: disposition, reason: '按原文处理', evidence: [quote],
        patches: disposition === 'resolved' ? [{ path: '/entities/-', value: {
          name: '小明', category: 'characters', subjectKind: 'individual', existingEntityId: null, revision: null,
          aliases: [], identityFacts: [], relationships: [], evidence: [quote], visualForms: [{
            proposedName: '默认造型', existingVisualId: null, scriptSetting: '', visualDescription: '',
            scriptSettingEvidence: [], evidence: [], occurrenceFacts: [quote],
            visualScope: { basis: 'observation', appliesTo: [quote], temporaryStates: [] }
          }] } }] : [] },
        directedIdentity: { threadId: 'directed', turnId: 'one' } };
    }
    const results = [];
    for (const task of input.tasks.filter(task => task.execute)) {
      const response = emptyResponse(input, task); await input.onChildResult(response); results.push(response);
    }
    return { results, parentError: null };
  });
  await f.supervisor.runScheduler({ projectId: f.projectId, operationId: 'directed' });
  const status = await f.supervisor.getStatus({ projectId: f.projectId });
  assert.equal(status.assetDirectory?.committedEpisodes, 2);
  assert.deepEqual(calls, [[1, 'extract'], [1, 'review'], [1, 'directed'], [2, 'extract'], [2, 'review']]);
  assert.equal(status.assetDirectory.entities.length, disposition === 'resolved' ? 1 : 0);
  assert.equal(status.assetDirectory.reviewCases.length, disposition === 'needs_review' ? 1 : 0);
});
