import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSoftwareWorkspace } from '../src/server/software-workspace.mjs';
import { createScreenplayPipelineSupervisor } from '../src/server/screenplay-pipeline-supervisor.mjs';
import { installScreenplayAgentPromptFixtures } from './fixtures/screenplay-agent-prompts.mjs';

// Public scheduling/persistence contracts; model quality is validated in the APP.
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const fixture = async (t, options) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-native-scheduler-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const engineRoot = join(root, 'engine');
  await installScreenplayAgentPromptFixtures(engineRoot);
  await writeFile(join(engineRoot, 'assets', 'catalog.json'), '{}');
  const workspace = createSoftwareWorkspace({ softwareRoot: join(root, 'software'), engineRoot });
  const supervisor = createScreenplayPipelineSupervisor({ workspace, ...options });
  const { projectId } = await supervisor.createProject({ displayName: 'native scheduler', screenplay: { filename: 'four.txt',
    buffer: Buffer.from(Array.from({ length: 4 }, (_, i) => `第${i + 1}集\n第${i + 1}场 房间\n小明走进房间。`).join('\n')) } });
  await supervisor.start({ projectId });
  return { supervisor, projectId, workspace };
};
const response = async (input, fail = false) => {
  const round = input.session.turns.length + 1;
  const parentThreadId = `parent-${input.episodeIndex}`;
  const session = { ...input.session, parentThreadId,
    turns: [...input.session.turns, { threadId: parentThreadId, turnId: `parent-turn-${round}`, status: 'completed' }] };
  await input.recordSession(session);
  await input.recordInvocationIdentity({ threadId: parentThreadId, turnId: `parent-turn-${round}` });
  const results = [];
  for (const task of input.tasks.filter(task => task.execute)) {
    const item = { category: task.category, threadId: `${parentThreadId}-${task.category}`, turnId: `child-${round}`,
      output: { episodeIndex: input.episodeIndex, category: task.category, sourceFingerprint: input.sourceFingerprint,
        ...(task.category === 'narrative' ? { narrativeEvents: [] } : { entities: [] }) }, toolCalls: [],
      ...(fail && task.category === 'scene_props' ? { error: { code: 'MODEL_UNAVAILABLE', message: 'network unavailable' } } : {}) };
    results.push(item);
    await input.onChildResult(item);
  }
  return { results, session, review: { accepted: input.tasks.map(task => task.category), rework: [] }, parentError: null };
};

for (const speed of [1, 2]) test(`saved processing speed ${speed} bounds episode parents and pause retains the entire admitted wave`, { timeout: 15000 }, async t => {
  const wave = deferred(); const release = deferred(); const entered = [];
  const { supervisor, projectId } = await fixture(t, { readProcessingSpeed: async () => speed,
    runEpisodeSession: async input => { entered.push(input.episodeIndex); if (entered.length === speed) wave.resolve(); await release.promise; return response(input); } });
  const running = supervisor.runScheduler({ projectId, operationId: `speed-${speed}` });
  t.after(() => release.resolve());
  await wave.promise;
  await supervisor.pause({ projectId, operationId: 'pause-wave' });
  release.resolve();
  await running;
  const status = await supervisor.getStatus({ projectId });
  assert.equal(status.run.lifecycle, 'paused');
  assert.equal(entered.length, speed);
  assert.equal(status.extractions.length, speed);
  assert.equal((await supervisor.getSchedulerStatus()).projects[0].episodeTicketLimit, speed);
});

test('an exhausted episode stops later dispatch while another admitted episode saves its successful result', { timeout: 20000 }, async t => {
  const entered = []; let failedRounds = 0; const firstPair = deferred();
  const { supervisor, projectId } = await fixture(t, { readProcessingSpeed: async () => 2,
    runEpisodeSession: async input => {
      if (!entered.includes(input.episodeIndex)) entered.push(input.episodeIndex);
      if (entered.length >= 2) firstPair.resolve();
      await firstPair.promise;
      if (input.episodeIndex === 1) failedRounds++;
      return response(input, input.episodeIndex === 1);
    } });
  await supervisor.runScheduler({ projectId, operationId: 'failure-wave' });
  const status = await supervisor.getStatus({ projectId });
  assert.deepEqual(entered.sort(), [1, 2]);
  assert.equal(failedRounds, 6);
  assert.equal(status.episodeExtractions.find(item => item.episodeIndex === 1).status, 'waiting_user_disposition');
  assert.equal(status.extractions[0].episodeIndex, 2);
  assert.ok(status.mergeBlocks.every(block => block.status !== 'committed'));
  await supervisor.retryExtraction({ projectId, operationId: 'retry-five' });
  await supervisor.runScheduler({ projectId, operationId: 'failure-wave-continued' });
  assert.equal(failedRounds, 11);
  assert.deepEqual(entered.sort(), [1, 2]);
  await supervisor.retryExtraction({ projectId, operationId: 'retry-five' });
  assert.equal((await supervisor.getStatus({ projectId })).episodeExtractions[0].status, 'waiting_user_disposition');
});
