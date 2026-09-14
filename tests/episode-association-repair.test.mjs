import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createSoftwareWorkspace } from '../src/server/software-workspace.mjs';
import { createScreenplayPipelineSupervisor } from '../src/server/screenplay-pipeline-supervisor.mjs';
import { runHostEpisodeSession } from '../src/server/screenplay-pipeline/host-episode-session.mjs';
import { compactReviewQuotes } from '../src/server/screenplay-pipeline/episode-quote-exchange.mjs';
import { installScreenplayAgentPromptFixtures } from './fixtures/screenplay-agent-prompts.mjs';
import { protagonistFixture } from './fixtures/directory-protagonists.mjs';
import { assertEpisodeAssociationReferences } from '../src/server/screenplay-pipeline/episode-association-repair.mjs';
import { projectPropsOutput } from '../src/server/screenplay-pipeline/props-output-exchange.mjs';

test('association validation collects every bad pair but does not select identities or touch valid entities', () => {
  const directory = { entities: [{ entityId: 'old', category: 'props' }, { entityId: 'redirected', category: 'props', redirectTo: 'old' }],
    visuals: [{ entityId: 'old', visualId: 'old-visual' }] };
  const output = { category: 'props', entities: [
    { name: '新箱', existingEntityId: null, visualForms: [{ existingVisualId: 'old-visual' }, { existingVisualId: null }] },
    { name: '旧杯', existingEntityId: 'old', visualForms: [{ existingVisualId: 'old-visual' }] },
    { name: '失效对象', existingEntityId: 'redirected', visualForms: [{ existingVisualId: null }] }
  ] };
  const before = structuredClone(output);
  assert.throws(() => assertEpisodeAssociationReferences(output, directory), error => {
    assert.equal(error.code, 'EPISODE_DIRECTORY_REFERENCE_INVALID');
    assert.equal(error.repairKind, 'association');
    assert.deepEqual(error.repairPaths, ['/entities/0/existingEntityId', '/entities/0/visualForms/0/existingVisualId',
      '/entities/0/visualForms/1/existingVisualId', '/entities/2/existingEntityId', '/entities/2/visualForms/0/existingVisualId']);
    return true;
  });
  assert.deepEqual(output, before);
  output.entities[0].visualForms[0].existingVisualId = null;
  output.entities[2].existingEntityId = null;
  assert.doesNotThrow(() => assertEpisodeAssociationReferences(output, directory));
});

const wire = output => {
  if (['people', 'scenes', 'props', 'creatures'].includes(output.category)) output = projectPropsOutput(output);
  const compact = compactReviewQuotes(output);
  const visit = value => Array.isArray(value) ? value.map(visit) : value && typeof value === 'object'
    ? Object.hasOwn(value, 'quoteRef') ? value.quoteRef
      : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item)])) : value;
  return { ...visit(compact.results), quotePool: compact.quotePool };
};

for (const disposition of ['resolved', 'needs_review']) test(`real pipeline and host retain extraction on association repair: ${disposition}`, { timeout: 30000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ka-association-repair-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const engineRoot = join(root, 'engine');
  await installScreenplayAgentPromptFixtures(engineRoot);
  await writeFile(join(engineRoot, 'assets/catalog.json'), '{}');
  const workspace = createSoftwareWorkspace({ softwareRoot: join(root, 'software'), engineRoot });
  let fullExtractions = 0, repairs = 0, original;
  const supervisor = createScreenplayPipelineSupervisor({ workspace, runEpisodeSession: async invocation => {
    if (invocation.phase === 'protagonists') return protagonistFixture(invocation);
    const task = invocation.tasks[0], index = invocation.episodeIndex;
    return runHostEpisodeSession({ invocation, runTurn: async ({ outputSchema, taskData }) => {
      const identity = { threadId: `${task.category}-${index}-${task.attempt}`, turnId: 'one', toolCalls: [] };
      const quote = { sceneIndex: index, text: index === 1 ? '他打开白色药品补给箱，拿起水杯。' : '他捡起新出现的白色宝箱，拿起水杯。' };
      if (outputSchema.properties.patches) {
        repairs++;
        assert.equal(outputSchema.properties.entities, undefined);
        assert.deepEqual(task.repair.output, original);
        assert.ok(taskData.directory || taskData.readPages, 'association repair needs frozen directory evidence');
        assert.ok(!JSON.stringify(taskData.results).includes('水杯'), 'unaffected props must not be regenerated');
        return { ...identity, output: wire({ findingId: 'props-validation', status: disposition, reason: '本次关联判断',
          evidence: [quote], patches: disposition === 'resolved' ? [{ path: '/entities/0/visualForms/0/existingVisualId', value: null }] : [] }) };
      }
      const makeEntity = (name, existingEntityId = null, existingVisualId = null) => ({ name, aliases: [], revision: null, existingEntityId,
        evidence: [quote], visualForms: [{ proposedName: name, existingVisualId, scriptSetting: '', visualDescription: '',
          scriptSettingEvidence: [], evidence: [], occurrenceFacts: [quote],
          visualScope: { basis: 'observation', appliesTo: [quote], temporaryStates: [] } }] });
      let entities = [];
      if (task.category === 'scenes') entities = [makeEntity('大厅', invocation.directory?.entities[0]?.entityId ?? null,
        invocation.directory?.visuals[0]?.visualId ?? null)];
      if (task.category === 'props') {
        const cup = invocation.directory?.entities.find(e => e.name === '水杯');
        const oldBox = invocation.directory?.entities.find(e => e.name === '白色药品补给箱');
        if (index === 2) fullExtractions++;
        entities = [makeEntity(index === 1 ? '白色药品补给箱' : '白色宝箱', null,
          index === 2 && fullExtractions === 1 ? invocation.directory.visuals.find(v => v.entityId === oldBox.entityId).visualId : null),
        makeEntity('水杯', cup?.entityId ?? null, invocation.directory?.visuals.find(v => v.entityId === cup?.entityId)?.visualId ?? null)];
      }
      const output = { episodeIndex: index, category: task.category, sourceFingerprint: invocation.sourceFingerprint, entities };
      if (task.category === 'props' && index === 2 && fullExtractions === 1) original = structuredClone(output);
      return { ...identity, output: wire({ ...output, directoryRequest: null }) };
    } });
  } });
  const { projectId } = await supervisor.createProject({ displayName: 'association repair', screenplay: { filename: 'two.txt',
    buffer: Buffer.from('第1集\n1-1 日 内 大厅\n他打开白色药品补给箱，拿起水杯。\n第2集\n2-1 日 内 大厅\n他捡起新出现的白色宝箱，拿起水杯。') } });
  await supervisor.start({ projectId });
  await supervisor.runScheduler({ projectId, operationId: 'repair' });
  const status = await supervisor.getStatus({ projectId });
  assert.equal(fullExtractions, 1, 'one bad association must not trigger another full props extraction');
  assert.equal(repairs, 1);
  assert.deepEqual(status.categoryProgress.map(lane => lane.completedEpisodes), [2, 2, disposition === 'resolved' ? 2 : 1, 2]);
  const beforeReplay = fullExtractions + repairs;
  await supervisor.runScheduler({ projectId, operationId: 'replay' });
  assert.equal(fullExtractions + repairs, beforeReplay, 'durable success is replayed without another model request');
});
