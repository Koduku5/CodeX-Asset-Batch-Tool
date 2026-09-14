import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSoftwareWorkspace } from '../src/server/software-workspace.mjs';
import { createScreenplayPipelineSupervisor } from '../src/server/screenplay-pipeline-supervisor.mjs';
import { installScreenplayAgentPromptFixtures } from './fixtures/screenplay-agent-prompts.mjs';
import { readScreenplayAgentPrompt, BUNDLED_SCREENPLAY_PROMPT_ROOT } from '../src/server/screenplay-pipeline/agent-prompt-resource.mjs';
import { CURRENT_EPISODE_SCHEMA_VERSION, episodeExtractionTasks, episodeCandidateOutputSchema } from '../src/server/screenplay-pipeline/episode-candidate-schema.mjs';

test('retired engine entrypoints are absent while current prompts and legacy schemas remain available', async () => {
  for (const file of ['engine/scripts/pipeline/build_current_formal_workbook.mjs',
    'engine/assets/剧本资产分析/候选提取/scene_props.md']) await assert.rejects(access(file), { code: 'ENOENT' });
  assert.deepEqual(episodeExtractionTasks(CURRENT_EPISODE_SCHEMA_VERSION), ['people', 'scenes', 'props', 'creatures']);
  for (const category of episodeExtractionTasks(CURRENT_EPISODE_SCHEMA_VERSION)) {
    assert.ok((await readScreenplayAgentPrompt({ sharedAssetsRoot: BUNDLED_SCREENPLAY_PROMPT_ROOT,
      task: 'candidate', category })).trim());
  }
  await assert.rejects(readScreenplayAgentPrompt({ sharedAssetsRoot: BUNDLED_SCREENPLAY_PROMPT_ROOT,
    task: 'candidate', category: 'scene_props' }), { code: 'SCREENPLAY_AGENT_PROMPT_INVALID' });
  assert.ok(episodeExtractionTasks(15).includes('scene_props'));
  assert.ok(episodeCandidateOutputSchema({ version: 15, episodeIndex: 1, category: 'scene_props', sourceFingerprint: 'a'.repeat(64) }));
  for (const task of ['world', 'production_note', 'importance']) {
    assert.ok((await readScreenplayAgentPrompt({ sharedAssetsRoot: BUNDLED_SCREENPLAY_PROMPT_ROOT, task })).trim());
  }
  for (const name of ['单集主会话', '实体视觉归并', '关联覆盖', '剧情事件']) {
    await assert.rejects(access(`engine/assets/剧本资产分析/${name}.md`), { code: 'ENOENT' });
  }
  for (const task of ['episode_parent', 'entity_visual_merge', 'association_coverage']) {
    await assert.rejects(readScreenplayAgentPrompt({ sharedAssetsRoot: BUNDLED_SCREENPLAY_PROMPT_ROOT, task }),
      { code: 'SCREENPLAY_AGENT_PROMPT_INVALID' });
  }
  await assert.rejects(readScreenplayAgentPrompt({ sharedAssetsRoot: BUNDLED_SCREENPLAY_PROMPT_ROOT,
    task: 'candidate', category: 'narrative' }), { code: 'SCREENPLAY_AGENT_PROMPT_INVALID' });
});

test('retired scheduler mode rejects before model dispatch and keeps project readable', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ka-retired-stage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const engineRoot = join(root, 'engine');
  await installScreenplayAgentPromptFixtures(engineRoot);
  const workspace = createSoftwareWorkspace({ softwareRoot: join(root, 'software'), engineRoot });
  let calls = 0;
  const supervisor = createScreenplayPipelineSupervisor({ workspace, categoryPipelines: false,
    runEpisodeSession: async () => { calls++; throw new Error('must not dispatch'); } });
  const { projectId } = await supervisor.createProject({ displayName: 'retired-stage', screenplay: {
    filename: 'test.txt', buffer: Buffer.from('第1集\n1-1 日 内 大厅\n小明坐下。') } });
  await supervisor.start({ projectId });
  await assert.rejects(supervisor.runScheduler({ projectId, operationId: 'retired-check' }),
    { code: 'SCREENPLAY_LEGACY_ANALYSIS_RETIRED' });
  assert.equal(calls, 0);
  assert.equal((await workspace.getProject(projectId)).projectId, projectId);
  assert.ok(await supervisor.getStatus({ projectId }));
});
