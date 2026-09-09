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
import { nativeSessionFixture } from './fixtures/screenplay-native-session.mjs';

test('native parent and four tasks read edited Markdown and preserve recorded rule identity', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ka-editable-rules-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const engineRoot = join(root, 'engine');
  await installScreenplayAgentPromptFixtures(engineRoot);
  const workspace = createSoftwareWorkspace({ softwareRoot: join(root, 'software'), engineRoot });
  const calls = [];
  const parents = [];
  const native = nativeSessionFixture((task, input) => {
    calls.push({ ...task, episodeIndex: input.episodeIndex });
    return task.category === 'narrative' ? { narrativeEvents: [] } : { entities: [] };
  });
  const supervisor = createScreenplayPipelineSupervisor({ workspace,
    runEpisodeSession: input => { parents.push(input.prompt); return native(input); } });
  const project = await supervisor.createProject({ displayName: 'editable-native', screenplay: {
    filename: 'rules.txt', buffer: Buffer.from('第一集\n第1场 房间\n小明坐下。\n第二集\n第1场 房间\n小明起身。') } });
  await supervisor.start({ projectId: project.projectId });
  const pathFor = category => join(workspace.sharedAssetsRoot, '剧本资产分析',
    category === 'narrative' ? '剧情事件.md' : `候选提取/${category}.md`);
  const categories = ['people', 'scene_props', 'creatures', 'narrative'];
  for (let episodeIndex = 1; episodeIndex <= 2; episodeIndex++) {
    const expected = new Map(categories.map(c => [c, `用户修改 ${c} 规则版本 ${episodeIndex}。\n`]));
    const parentPrompt = `用户修改主会话版本 ${episodeIndex}。\n`;
    await writeFile(join(workspace.sharedAssetsRoot, '剧本资产分析', '单集主会话.md'), parentPrompt);
    for (const [category, text] of expected) await writeFile(pathFor(category), text);
    const result = await supervisor.extractEpisode({ projectId: project.projectId, episodeIndex,
      operationId: `extract-${episodeIndex}` });
    assert.equal(calls.length, episodeIndex * 4);
    assert.equal(parents.at(-1), parentPrompt);
    for (const input of calls.filter(c => c.episodeIndex === episodeIndex)) assert.equal(input.prompt, expected.get(input.category));
    for (const checkpoint of result.checkpoints) assert.equal(checkpoint.promptSha256,
      createHash('sha256').update(expected.get(checkpoint.category)).digest('hex'));
  }
  const recovered = await supervisor.extractEpisode({ projectId: project.projectId, episodeIndex: 1, operationId: 'extract-1' });
  assert.equal(calls.length, 8, 'editing rules must not silently rerun completed work');
  assert.equal(recovered.checkpoints[0].promptSha256,
    createHash('sha256').update('用户修改 people 规则版本 1。\n').digest('hex'));
});

test('closed JSON clients exclude host instructions and tools while retaining runtime configuration', () => {
  const base = { env: { PATH: 'runtime-path' }, config: { model: 'configured-model',
    features: { respect_system_proxy: true, shell_tool: true, skip_host_skill_discovery: false } },
    configOverrides: ['custom=1'] };
  const result = closedJsonCodexOptions(base);
  assert.equal(result.config.project_doc_max_bytes, 0);
  assert.equal(result.config.features.skip_host_skill_discovery, true);
  assert.equal(result.config.features.shell_tool, false);
  assert.equal(result.config.features.plugins, false);
  assert.equal(result.config.features.respect_system_proxy, true);
  assert.equal(result.config.model, 'configured-model');
  assert.deepEqual(result.configOverrides, ['custom=1', 'mcp_servers={}']);
  assert.equal(base.config.features.shell_tool, true);
});
