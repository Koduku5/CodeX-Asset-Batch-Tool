import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSoftwareWorkspace } from '../src/server/software-workspace.mjs';
import { createScreenplayPipelineSupervisor } from '../src/server/screenplay-pipeline-supervisor.mjs';
import { installScreenplayAgentPromptFixtures } from './fixtures/screenplay-agent-prompts.mjs';
import { closedJsonCodexOptions } from '../src/server/codex-sdk-options.mjs';
import { readScreenplayPipelineState } from '../src/server/screenplay-pipeline/state-store.mjs';
import { readEpisodeCandidateResult } from '../src/server/screenplay-pipeline/episode-candidate-store.mjs';
import { linkedEpisodeSessionFixture as nativeSessionFixture } from './fixtures/linked-episode-session.mjs';

test('four independent lanes read edited Markdown and preserve saved rule identity', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ka-editable-rules-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const engineRoot = join(root, 'engine');
  await installScreenplayAgentPromptFixtures(engineRoot);
  const workspace = createSoftwareWorkspace({ softwareRoot: join(root, 'software'), engineRoot });
  const calls = [];
  const native = nativeSessionFixture((task, input) => {
    assert.equal(input.phase, 'extract');
    calls.push({ ...task, projectId: input.projectId });
    const quote = { sceneIndex: 1, text: '小明坐在房间。' };
    return { entities: task.category === 'scenes' ? [{ name: '房间', aliases: [], evidence: [], revision: null,
      existingEntityId: null, visualForms: [{ proposedName: '房间【内景】', existingVisualId: null,
        scriptSetting: '', scriptSettingEvidence: [], visualDescription: '', evidence: [],
        occurrenceFacts: [quote], visualScope: { basis: 'observation', appliesTo: [quote], temporaryStates: [] } }] }] : [] };
  });
  const supervisor = createScreenplayPipelineSupervisor({ workspace, runEpisodeSession: native });
  await assert.rejects(supervisor.extractEpisode({ projectId: 'retired', episodeIndex: 1, operationId: 'retired' }),
    { code: 'SCREENPLAY_LEGACY_ANALYSIS_RETIRED' });
  await assert.rejects(supervisor.recoverEpisode({ projectId: 'retired', episodeIndex: 1, operationId: 'retired' }),
    { code: 'SCREENPLAY_LEGACY_ANALYSIS_RETIRED' });
  assert.equal(calls.length, 0, 'retired direct entrypoints cannot dispatch or read a replacement prompt');
  const categories = ['people', 'scenes', 'props', 'creatures'];
  for (const version of [1, 2]) {
    const { projectId } = await supervisor.createProject({ displayName: `editable-lanes-${version}`, screenplay: {
      filename: 'rules.txt', buffer: Buffer.from('第一集\n1-1 日 内 房间\n小明坐在房间。') } });
    const expected = new Map(categories.map(c => [c, `用户修改 ${c} 规则版本 ${version}。\n`]));
    for (const [category, text] of expected) await writeFile(join(workspace.sharedAssetsRoot,
      '剧本资产分析', '候选提取', `${category}.md`), text);
    await supervisor.start({ projectId });
    await supervisor.runScheduler({ projectId, operationId: `edited-${version}` });
    const projectCalls = calls.filter(c => c.projectId === projectId);
    assert.equal(projectCalls.length, 4);
    for (const input of projectCalls) assert.equal(input.prompt, expected.get(input.category));
    const project = await workspace.getProject(projectId);
    const { document } = await readScreenplayPipelineState(project.projectRoot, projectId);
    const saved = await readEpisodeCandidateResult(project.projectRoot, 1, document);
    for (const checkpoint of saved.checkpoints) assert.equal(checkpoint.promptSha256,
      createHash('sha256').update(expected.get(checkpoint.category)).digest('hex'));
    for (const category of categories) await writeFile(join(workspace.sharedAssetsRoot,
      '剧本资产分析', '候选提取', `${category}.md`), 'later edit');
    const reread = await readEpisodeCandidateResult(project.projectRoot, 1, document);
    assert.deepEqual(reread.checkpoints, saved.checkpoints, 'editing prompts must not change saved receipts');
  }
});

test('closed JSON clients exclude host instructions and tools while retaining runtime configuration', () => {
  const base = { env: { PATH: 'runtime-path' }, config: { model: 'configured-model',
    features: { respect_system_proxy: true, shell_tool: true, skip_host_skill_discovery: false } },
    configOverrides: ['custom=1'] };
  const result = closedJsonCodexOptions(base);
  assert.equal(result.config.project_doc_max_bytes, 0);
  assert.equal(result.config.skills.include_instructions, false);
  assert.equal(result.config.skills.bundled.enabled, false);
  assert.equal(result.config.features.skip_host_skill_discovery, true);
  assert.equal(result.config.features.shell_tool, false);
  assert.equal(result.config.features.plugins, false);
  assert.equal(result.config.features.respect_system_proxy, true);
  assert.equal(result.config.model, 'configured-model');
  assert.deepEqual(result.configOverrides, ['custom=1', 'mcp_servers={}']);
  assert.equal(base.config.features.shell_tool, true);
});
