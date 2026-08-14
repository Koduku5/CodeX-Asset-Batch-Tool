import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CODEX_AGENT_ACTIONS,
  CodexAgentWorkerError,
  readCodexModelLabel,
  reconcileAnalysisAssetIdentities,
  runCodexAgentAction,
  runCodexAgentWorkerCli,
  sanitizeAgentText,
  SOFTWARE_EPISODE_ASSET_SKILL_PATH,
  SOFTWARE_PIPELINE_SKILL_PATH
} from '../src/server/codex-agent-worker.mjs';
import { EMPTY_WORLD_OVERVIEW_CONTENT } from '../src/server/codex-agent/build-world-overview.mjs';
import { classifyRuntimeError } from '../src/server/codex-agent/worker-runtime.mjs';
import { readCodexRuntimeConfig } from '../src/server/codex-runtime-config.mjs';
import {
  currentProjectExecutionContext,
  projectExecutionChildEnvironment
} from '../engine/scripts/lib/pipeline_runtime.mjs';

const WORKER_PATH = fileURLToPath(new URL('../src/server/codex-agent-worker.mjs', import.meta.url));
const EPISODE_WRITER_PATH = fileURLToPath(new URL('../engine/scripts/pipeline/write_episode_analysis.py', import.meta.url));
const PYTHON_TEST_ENV = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' };

test('worker CLI restores its verified project execution context before running actions', async () => {
  const executionId = `execution-${'a'.repeat(32)}`;
  const argv = ['node', 'worker', 'analyze-screenplay', 'C:\\project', 'C:\\skill\\SKILL.md', 'model', 'high'];
  let observed = null;
  const result = await runCodexAgentWorkerCli({
    argv,
    environment: { KA_PROJECT_EXECUTION_ID: executionId },
    canonicalizeProject: async () => 'C:\\canonical-project',
    readExecutionLease: async () => ({
      executionId,
      owner: 'pipeline',
      action: 'analyze-screenplay',
      phase: 'analysis'
    }),
    classifyExecutionLease: async () => 'active',
    runAction: async (input, options) => {
      observed = {
        context: currentProjectExecutionContext(),
        childEnvironment: projectExecutionChildEnvironment({
          Path: 'C:\\runtime',
          ka_project_execution_id: `execution-${'b'.repeat(32)}`
        }),
        input,
        options
      };
      return 'completed';
    }
  });

  assert.equal(result, 'completed');
  assert.deepEqual(observed.context, { executionId, owner: 'pipeline' });
  assert.deepEqual(observed.childEnvironment, {
    Path: 'C:\\runtime',
    KA_PROJECT_EXECUTION_ID: executionId
  });
  assert.equal(observed.input.projectRoot, 'C:\\canonical-project');
  assert.equal(observed.options.pipelineSkillPath, 'C:\\skill\\SKILL.md');
  assert.equal(currentProjectExecutionContext(), null);
});

test('worker CLI binds every fixed action to the authorizing lease action and phase', async () => {
  const executionId = `execution-${'e'.repeat(32)}`;
  const allowed = [
    ['analyze-screenplay', 'analyze-screenplay', 'analysis'],
    ['analyze-screenplay', 'run-full-pipeline', 'analysis'],
    ['analyze-screenplay', 'build-scoped-workbook', 'analysis'],
    ['build-world-overview', 'build-world-overview', 'world-overview'],
    ['build-world-overview', 'run-full-pipeline', 'world-overview'],
    ['build-world-overview', 'build-scoped-workbook', 'world-overview'],
    ['complete-asset-visual-specs', 'complete-asset-visual-specs', 'asset-visual-specs'],
    ['complete-asset-visual-specs', 'run-full-pipeline', 'asset-visual-specs'],
    ['complete-asset-visual-specs', 'build-scoped-workbook', 'asset-visual-specs'],
    ['complete-asset-visual-specs', 'finalize-after-confirmation', 'asset-visual-specs'],
    ['classify-prompt-branches', 'classify-prompt-branches', 'excel']
  ];
  let actionCalls = 0;
  const invoke = ([workerAction, leaseAction, leasePhase]) => runCodexAgentWorkerCli({
    argv: ['node', 'worker', workerAction, 'C:\\project', 'C:\\skill\\SKILL.md', '', ''],
    environment: { KA_PROJECT_EXECUTION_ID: executionId },
    canonicalizeProject: async () => 'C:\\canonical-project',
    readExecutionLease: async () => ({
      executionId,
      owner: 'pipeline',
      action: leaseAction,
      phase: leasePhase
    }),
    classifyExecutionLease: async () => 'active',
    runAction: async () => { actionCalls += 1; }
  });

  for (const authorization of allowed) await invoke(authorization);
  assert.equal(actionCalls, allowed.length);

  for (const authorization of [
    ['analyze-screenplay', 'run-full-pipeline', 'world-overview'],
    ['classify-prompt-branches', 'run-full-pipeline', 'excel'],
    ['complete-asset-visual-specs', 'finalize-after-confirmation', 'excel']
  ]) {
    await assert.rejects(
      invoke(authorization),
      (error) => error?.code === 'PROJECT_EXECUTION_ACTION_MISMATCH'
    );
  }
  assert.equal(actionCalls, allowed.length);
});

test('worker CLI fails closed before an action when execution identity is missing or mismatched', async () => {
  const executionId = `execution-${'c'.repeat(32)}`;
  const argv = ['node', 'worker', 'analyze-screenplay', 'C:\\project', 'C:\\skill\\SKILL.md', '', ''];
  let actionCalls = 0;
  const common = {
    argv,
    canonicalizeProject: async () => 'C:\\canonical-project',
    classifyExecutionLease: async () => 'active',
    runAction: async () => { actionCalls += 1; }
  };

  await assert.rejects(
    runCodexAgentWorkerCli({ ...common, environment: {} }),
    (error) => error?.code === 'PROJECT_EXECUTION_LOST'
  );
  await assert.rejects(
    runCodexAgentWorkerCli({
      ...common,
      environment: { KA_PROJECT_EXECUTION_ID: 'execution-invalid' }
    }),
    (error) => error?.code === 'PROJECT_EXECUTION_INVALID'
  );
  await assert.rejects(
    runCodexAgentWorkerCli({
      ...common,
      environment: { KA_PROJECT_EXECUTION_ID: executionId },
      readExecutionLease: async () => ({
        executionId: `execution-${'d'.repeat(32)}`,
        owner: 'pipeline'
      })
    }),
    (error) => error?.code === 'PROJECT_EXECUTION_MISMATCH'
  );
  assert.equal(actionCalls, 0);
});

test('child environment never trusts an ambient execution id without an active context', () => {
  assert.deepEqual(projectExecutionChildEnvironment({
    Path: 'C:\\runtime',
    KA_PROJECT_EXECUTION_ID: `execution-${'e'.repeat(32)}`,
    private: 42
  }), { Path: 'C:\\runtime' });
});

const createProject = async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-codex-agent-worker-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  return root;
};

test('worker CLI resolves the default screenplay root before checking its execution lease', async (context) => {
  const root = await createProject(context);
  const executionId = `execution-${'f'.repeat(32)}`;
  await assert.rejects(
    runCodexAgentWorkerCli({
      argv: ['node', 'worker', 'analyze-screenplay', root, 'C:\\skill\\SKILL.md', '', ''],
      environment: { KA_PROJECT_EXECUTION_ID: executionId },
      canonicalizeProject: async () => root,
      runAction: async () => { throw new Error('must not run without a lease'); }
    }),
    (error) => error instanceof CodexAgentWorkerError
      && error.code === 'PROJECT_EXECUTION_MISMATCH'
  );
});

const createSoftwareSkill = async (context) => {
  const softwareRoot = await mkdtemp(path.join(os.tmpdir(), 'ka-codex-software-skill-'));
  context.after(() => rm(softwareRoot, { recursive: true, force: true }));
  const skillRoot = path.join(softwareRoot, 'runtime', 'skills', 'ka-script-pipeline');
  const episodeAssetSkillRoot = path.join(softwareRoot, 'runtime', 'skills', 'ka-episode-asset-analysis');
  await Promise.all([
    mkdir(skillRoot, { recursive: true }),
    mkdir(episodeAssetSkillRoot, { recursive: true })
  ]);
  const skillPath = path.join(skillRoot, 'SKILL.md');
  await Promise.all([
    writeFile(skillPath, '# controlled ka-script-pipeline\n', 'utf8'),
    writeFile(
      path.join(episodeAssetSkillRoot, 'SKILL.md'),
      '# 单集资产分析 Skill\nTEST_EPISODE_SKILL_BODY_ONLY\n',
      'utf8'
    )
  ]);
  return skillPath;
};

const episodeAnalysis = (episode = 1) => ({
  source: 'screenplay.docx',
  episode,
  scriptAnalysis: [],
  assets: { characters: [], creatures: [], extras: [], scenes: [], props: [] },
  exclusions: [{ item: '本集检查', reason: '测试夹具没有需要登记的记录' }]
});

const sdkExtraAsset = (overrides = {}) => ({
  assetId: null,
  assetName: '测试群演',
  productionNotes: '完整制作说明',
  faction: '测试组织｜测试群体',
  scriptSetting: '剧本明确设定',
  inferenceBasis: '可复核推演依据',
  aliases: [],
  firstRequiredEpisode: 1,
  firstRequiredOrder: 1,
  ...overrides
});

const standardEvents = async function* (
  action,
  {
    completed = true,
    episode = 1,
    analysis = episodeAnalysis(episode),
    worldOverview = '统一的完整世界观总览正文'
  } = {}
) {
  yield { type: 'thread.started', thread_id: 'must-not-be-logged' };
  yield { type: 'turn.started' };
  yield {
    type: 'item.completed',
    item: { id: 'reason-1', type: 'reasoning', text: 'private chain of thought' }
  };
  yield {
    type: 'item.completed',
    item: {
      id: 'command-1',
      type: 'command_execution',
      command: 'powershell.exe D:\\private\\read-only-check.ps1',
      aggregated_output: 'OPENAI_API_KEY=secret-token',
      exit_code: 0,
      status: 'completed'
    }
  };
  yield {
    type: 'item.completed',
    item: {
      id: 'message-1',
      type: 'agent_message',
      text: JSON.stringify({
        completed,
        action,
        summary: completed ? '正式状态已落盘' : '正式校验未通过',
        processedCount: 1,
        ...(action === 'analyze-screenplay' ? { analysis } : {}),
        ...(action === 'build-world-overview' ? { worldOverview } : {})
      })
    }
  };
  yield { type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 20, reasoning_output_tokens: 10 } };
};

const candidateRecord = ({
  name = '角色甲', episode = 1, category = 'characters', faction = '本地｜测试',
  presence = 'speaking'
} = {}) => ({
  proposedName: name,
  aliases: [],
  scriptSetting: `${name}在第${episode}集实际出现。`,
  mentions: [{
    surface: name,
    sceneAnchorBlockId: `EP${String(episode).padStart(4, '0')}-B00001`,
    presence,
    evidenceBlockIds: [`EP${String(episode).padStart(4, '0')}-B00001`]
  }],
  explicitIdentityLinks: [],
  firstRequiredOrder: 1,
  ...(['characters', 'creatures', 'extras'].includes(category) ? { faction } : {})
});

const candidateEnvelope = ({
  episode = 1, source = 'mini.txt', category = 'characters', record = candidateRecord({ episode, category })
} = {}) => ({
  source,
  episode,
  scriptAnalysis: [],
  candidates: {
    characters: [], creatures: [], extras: [], scenes: [], props: [],
    [category]: [record]
  },
  exclusions: []
});

const candidateEvents = async function* (analysis) {
  yield { type: 'thread.started', thread_id: 'candidate-thread-private' };
  yield { type: 'turn.started' };
  yield {
    type: 'item.completed',
    item: {
      type: 'agent_message',
      text: JSON.stringify({
        completed: true,
        action: 'extract-episode-candidates',
        summary: '候选提取完成',
        processedCount: 1,
        analysis
      })
    }
  };
  yield { type: 'turn.completed', usage: {} };
};

const analysisProgress = ({ discovered = [1], completed = [], currentEpisode = null } = {}) => ({
  discoveredEpisodes: discovered,
  completedEpisodes: completed,
  currentEpisode,
  currentSessionToken: currentEpisode === null ? null : 'private-session-token'
});

const analysisProgressSequence = (...states) => {
  let index = 0;
  return async () => {
    if (index >= states.length) throw new Error('unexpected analysis progress read');
    const state = states[index];
    index += 1;
    return state;
  };
};

const analysisRuntime = (calls = []) => ({
  prepareAnalysisEpisode: async (input) => { calls.push(['prepare', input.episode, input.resume]); },
  commitAnalysisEpisode: async (input) => { calls.push(['commit', input.episode, input.analysis]); },
  pageWorldRecords: async ({ offset }) => ({
    total: 1,
    offset,
    nextOffset: null,
    factsFingerprint: 'f'.repeat(64),
    records: [{ item: '测试事实', content: '测试世界观事实' }]
  }),
  commitWorldOverview: async () => {}
});

test('fixed episode writer binds source to the active episode snapshot before atomic write', async (context) => {
  const root = await createProject(context);
  const cache = path.join(root, 'cache');
  await mkdir(path.join(cache, '单集原文'), { recursive: true });
  await Promise.all([
    writeFile(path.join(cache, '阅读进度.json'), JSON.stringify({
      status: 'in_progress', currentEpisode: 1, currentSessionToken: 'fixed-token'
    }), 'utf8'),
    writeFile(path.join(cache, '.pipeline.lock'), JSON.stringify({
      kind: 'analysis_episode', key: 'episode:1', token: 'fixed-token'
    }), 'utf8'),
    writeFile(path.join(cache, '单集原文', '第001集.json'), JSON.stringify({
      source: 'screenplay.docx', episode: 1
    }), 'utf8')
  ]);
  const analysis = episodeAnalysis(1);
  const written = spawnSync('python', [EPISODE_WRITER_PATH, root, '1'], {
    input: JSON.stringify(analysis), encoding: 'utf8', timeout: 5000, env: PYTHON_TEST_ENV
  });
  assert.equal(written.status, 0, written.stderr);
  assert.deepEqual(
    JSON.parse(await readFile(path.join(cache, '单集分析', '第001集.json'), 'utf8')),
    analysis
  );

  const rebound = spawnSync('python', [EPISODE_WRITER_PATH, root, '1'], {
    input: JSON.stringify({ ...analysis, source: './cache/单集原文/第001集.json' }),
    encoding: 'utf8',
    timeout: 5000,
    env: PYTHON_TEST_ENV
  });
  assert.equal(rebound.status, 0, rebound.stderr);
  assert.deepEqual(
    JSON.parse(await readFile(path.join(cache, '单集分析', '第001集.json'), 'utf8')),
    analysis
  );

  await writeFile(
    path.join(cache, '单集原文', '第001集.json'),
    JSON.stringify({ source: null, episode: 1 }),
    'utf8'
  );
  const invalidRawMetadata = spawnSync('python', [EPISODE_WRITER_PATH, root, '1'], {
    input: JSON.stringify(analysis), encoding: 'utf8', timeout: 5000, env: PYTHON_TEST_ENV
  });
  assert.equal(invalidRawMetadata.status, 1);
  assert.notEqual(invalidRawMetadata.stderr.trim(), '');
  assert.deepEqual(
    JSON.parse(await readFile(path.join(cache, '单集分析', '第001集.json'), 'utf8')),
    analysis
  );
});

test('fixed backend owns start, atomic analysis write, sync and complete end to end', async (context) => {
  const root = await createProject(context);
  await Promise.all([
    cp(fileURLToPath(new URL('../engine/scripts', import.meta.url)), path.join(root, 'scripts'), { recursive: true }),
    cp(fileURLToPath(new URL('../engine/assets', import.meta.url)), path.join(root, 'assets'), { recursive: true }),
    mkdir(path.join(root, '剧本'), { recursive: true })
  ]);
  await writeFile(path.join(root, '剧本', 'mini.txt'), '第一集\n角色甲在固定地点保管一件旧物。\n', 'utf8');
  const extracted = spawnSync('python', [
    path.join(root, 'scripts', 'pipeline', 'extract_screenplay.py'), root
  ], { encoding: 'utf8', timeout: 10000 });
  assert.equal(extracted.status, 0, extracted.stderr);

  const analysis = candidateEnvelope();
  const createCodex = async () => ({
    startThread: (options) => ({
      runStreamed: async () => ({
        events: candidateEvents(analysis)
      }),
      options
    })
  });
  const result = await runCodexAgentAction(
    { action: 'analyze-screenplay', projectRoot: root },
    {
      createCodex,
      resolveModelLabel: async () => 'gpt-test',
      emit: () => {},
      totalTimeoutMs: 30000,
      idleTimeoutMs: 15000
    }
  );
  assert.equal(result.processedCount, 1);
  const screenplayCache = path.join(root, 'cache', 'screenplay');
  const progress = JSON.parse(await readFile(path.join(screenplayCache, '阅读进度.json'), 'utf8'));
  assert.deepEqual(progress.completedEpisodes, [1]);
  assert.equal(progress.currentEpisode, null);
  assert.equal(progress.status, 'complete');
  const formalAnalysis = JSON.parse(
    await readFile(path.join(screenplayCache, '单集分析', '第001集.json'), 'utf8')
  );
  assert.equal(formalAnalysis.assets.characters[0].assetName, '角色甲');
  assert.equal(formalAnalysis.assets.characters[0].assetId, 'CHAR-001-EP1');
  assert.deepEqual(formalAnalysis.exclusions, []);

  const candidatePath = path.join(screenplayCache, '候选分析', '第001集.json');
  const staleCandidate = JSON.parse(await readFile(candidatePath, 'utf8'));
  staleCandidate.scriptAnalysis = [{
    item: '旧物保管规则｜持有人',
    content: '本剧中，角色甲在固定地点保管旧物。'
  }];
  await writeFile(candidatePath, JSON.stringify(staleCandidate), 'utf8');
  let repairAttempts = 0;
  const repairPrompts = [];
  const repaired = await runCodexAgentAction(
    { action: 'analyze-screenplay', projectRoot: root },
    {
      createCodex: async () => ({
        startThread: () => ({
          runStreamed: async (prompt) => {
            repairPrompts.push(prompt);
            repairAttempts += 1;
            const next = candidateEnvelope();
            if (repairAttempts === 1) {
              next.scriptAnalysis = [{
                item: '旧物保管规则｜持有人',
                content: '本剧中，角色甲在固定地点保管旧物。'
              }];
            }
            return { events: candidateEvents(next) };
          }
        })
      }),
      resolveModelLabel: async () => 'gpt-test',
      emit: () => {},
      totalTimeoutMs: 30000,
      idleTimeoutMs: 15000
    }
  );
  assert.equal(repaired.processedCount, 1);
  assert.equal(repairAttempts, 2);
  assert.match(repairPrompts[1], /scriptAnalysis.*不得写集数.*本集\/本剧/u);
  assert.deepEqual(
    JSON.parse(await readFile(candidatePath, 'utf8')).scriptAnalysis,
    []
  );
});

test('pipeline failures expose the sanitized snapshot validation reason', async (context) => {
  const root = await createProject(context);
  await Promise.all([
    cp(fileURLToPath(new URL('../engine/scripts', import.meta.url)), path.join(root, 'scripts'), { recursive: true }),
    cp(fileURLToPath(new URL('../engine/assets', import.meta.url)), path.join(root, 'assets'), { recursive: true }),
    mkdir(path.join(root, '剧本'), { recursive: true })
  ]);
  await writeFile(path.join(root, '剧本', 'mini.txt'), '第一集\n一群守卫在门前列队。\n', 'utf8');
  const extracted = spawnSync('python', [
    path.join(root, 'scripts', 'pipeline', 'extract_screenplay.py'), root
  ], { encoding: 'utf8', timeout: 10000 });
  assert.equal(extracted.status, 0, extracted.stderr);

  const validExtra = candidateRecord({ name: '守卫群', category: 'extras' });
  const analysis = candidateEnvelope({ category: 'extras', record: validExtra });
  const rawPath = path.join(root, 'cache', 'screenplay', '单集原文', '第001集.json');
  await assert.rejects(
    runCodexAgentAction(
      { action: 'analyze-screenplay', projectRoot: root },
      {
        createCodex: async () => ({
          startThread: () => ({
            runStreamed: async () => {
              const changedRaw = JSON.parse(await readFile(rawPath, 'utf8'));
              changedRaw.title = `${changedRaw.title}（已变化）`;
              await writeFile(rawPath, JSON.stringify(changedRaw), 'utf8');
              return { events: candidateEvents(analysis) };
            }
          })
        }),
        resolveModelLabel: async () => 'gpt-test',
        emit: () => {},
        totalTimeoutMs: 10000,
        idleTimeoutMs: 5000
      }
    ),
    (error) => error instanceof CodexAgentWorkerError
      && error.code === 'ANALYSIS_PIPELINE_FAILED'
      && /第 1 集原文快照与切分指纹不一致/u.test(error.message)
      && !error.message.includes(root)
  );
});

test('Codex model label reports only an explicit top-level CLI model', async () => {
  assert.equal(await readCodexModelLabel({
    readConfig: async () => 'model = "gpt-5.4-codex"\nmodel_reasoning_effort = "high"\n'
  }), 'gpt-5.4-codex');
  assert.equal(await readCodexModelLabel({
    readConfig: async () => '[profiles.demo]\nmodel = "profile-only"\n'
  }), 'Codex 默认模型');
  assert.equal(await readCodexModelLabel({
    readConfig: async () => 'model = "unsafe model name"\n'
  }), 'Codex 默认模型');
  assert.equal(await readCodexModelLabel({
    readConfig: async () => { throw new Error('missing'); }
  }), 'Codex 默认模型');
  assert.deepEqual(await readCodexRuntimeConfig({
    readConfig: async () => 'model = "gpt-5.6-sol"\nmodel_reasoning_effort = "xhigh"\n'
  }), {
    model: 'gpt-5.6-sol',
    reasoningEffort: 'xhigh',
    analysisConcurrency: 3,
    modelLabel: 'gpt-5.6-sol',
    reasoningEffortLabel: 'xhigh',
    source: 'local-codex-config'
  });
});

const classificationEvents = async function* () {
  yield { type: 'thread.started', thread_id: 'classification-thread-private' };
  yield { type: 'turn.started' };
  yield {
    type: 'item.completed',
    item: {
      type: 'agent_message',
      text: JSON.stringify({
        completed: true,
        action: 'classify-prompt-branches',
        summary: '本页判断完成',
        assignments: [{ key: '场景:SCENE-001-EP1', selectedConditionModuleIds: ['forest-highway'] }]
      })
    }
  };
  yield { type: 'turn.completed', usage: {} };
};

const makeClassificationSession = (calls, { pages = true } = {}) => ({
  pages: pages ? [{
    page: 1,
    relativeRequestPath: 'cache/.fixed/request-00001.json',
    outputSchema: { type: 'object', properties: { action: { enum: ['classify-prompt-branches'] } } }
  }] : [],
  validatePageResult(page, value) {
    calls.push(['validate', page.page, value.assignments]);
    return value.assignments;
  },
  async commit(results) {
    calls.push(['commit', results]);
    return { processedCount: pages ? 1 : 2, semanticPageCount: pages ? 1 : 0 };
  },
  async rollback() { calls.push(['rollback']); }
});

test('worker exposes only fixed semantic pipeline actions', async (context) => {
  const root = await createProject(context);
  assert.deepEqual(CODEX_AGENT_ACTIONS, [
    'analyze-screenplay',
    'build-world-overview',
    'complete-asset-visual-specs',
    'classify-prompt-branches'
  ]);
  let created = false;
  const createCodex = async () => {
    created = true;
    throw new Error('must not be reached');
  };
  for (const action of [
    'shell',
    'generate',
    'claim-next-builtin-image',
    'generate-next-builtin-image',
    ''
  ]) {
    await assert.rejects(
      runCodexAgentAction({ action, projectRoot: root }, { createCodex }),
      (error) => error instanceof CodexAgentWorkerError && error.code === 'ACTION_NOT_ALLOWED'
    );
  }
  for (const key of ['prompt', 'model', 'path', 'args', 'pipelineSkillPath']) {
    await assert.rejects(
      runCodexAgentAction({ action: 'classify-prompt-branches', projectRoot: root, [key]: 'forbidden' }, { createCodex }),
      (error) => error instanceof CodexAgentWorkerError && error.code === 'INVALID_WORKER_INPUT'
    );
  }
  assert.equal(created, false);
});

test('visual specifications use one read-only SDK thread and one atomic commit per asset', async (context) => {
  const root = await createProject(context);
  const pipelineSkillPath = await createSoftwareSkill(context);
  const requests = [
    {
      requestToken: 'token-char',
      asset: {
        category: 'characters', assetId: 'CHAR-008-EP3', assetName: '测试角色',
        faction: '测试组织｜测试部门（成员）', scriptSetting: '剧本明确角色事实', aliases: [],
        firstRequiredEpisode: 3, firstRequiredOrder: 1,
        worldContext: {
          version: 1, assetId: 'CHAR-008-EP3', globalFrame: '统一的完整世界观总览',
          scope: { category: 'characters', firstRequiredEpisode: 3, firstRequiredOrder: 1 },
          relevantWorldFacts: [], retrievalSummary: {
            sourceFactCount: 0, matchedFactCount: 0, selectedFactCount: 0,
            omittedAsDuplicate: 0, truncated: false
          }
        }
      }
    },
    {
      requestToken: 'token-prop',
      asset: {
        category: 'props', assetId: 'PROP-002-EP4', assetName: '测试道具',
        scriptSetting: '剧本明确道具事实', aliases: [], firstRequiredEpisode: 4, firstRequiredOrder: 1,
        worldContext: {
          version: 1, assetId: 'PROP-002-EP4', globalFrame: '统一的完整世界观总览',
          scope: { category: 'props', firstRequiredEpisode: 4, firstRequiredOrder: 1 },
          relevantWorldFacts: [], retrievalSummary: {
            sourceFactCount: 0, matchedFactCount: 0, selectedFactCount: 0,
            omittedAsDuplicate: 0, truncated: false
          }
        }
      }
    }
  ];
  const scriptCalls = [];
  let nextIndex = 0;
  let commitCount = 0;
  let threadCount = 0;
  const runVisualSpecScript = async ({ command, payload }) => {
    scriptCalls.push([command, payload ?? null]);
    if (command === 'start') return { ok: true, done: false, completed: 0, total: 2 };
    if (command === 'next') return { ok: true, done: false, completed: nextIndex, total: 2, ...requests[nextIndex++] };
    commitCount += 1;
    return {
      ok: true,
      done: commitCount === 2,
      completed: commitCount,
      total: 2,
      assetId: payload.assetId
    };
  };
  const createCodex = async () => ({
    startThread(options) {
      const request = requests[threadCount++];
      assert.equal(options.sandboxMode, 'read-only');
      assert.equal(options.networkAccessEnabled, false);
      return {
        async runStreamed(prompt, { outputSchema }) {
          assert.match(prompt, new RegExp(request.asset.assetId, 'u'));
          assert.equal(prompt.includes(request === requests[0] ? requests[1].asset.assetId : requests[0].asset.assetId), false);
          assert.equal(outputSchema.properties.assetId.enum[0], request.asset.assetId);
          const events = async function* () {
            yield { type: 'thread.started' };
            yield { type: 'turn.started' };
            yield {
              type: 'item.completed',
              item: {
                type: 'agent_message',
                text: JSON.stringify({
                  completed: true,
                  action: 'complete-asset-visual-specs',
                  summary: '当前资产视觉规格已完成',
                  processedCount: 1,
                  assetId: request.asset.assetId,
                  requestToken: request.requestToken,
                  productionNotes: `完整视觉规格-${request.asset.assetId}`,
                  inferenceBasis: `推演依据-${request.asset.assetId}`
                })
              }
            };
            yield { type: 'turn.completed' };
          };
          return { events: events() };
        }
      };
    }
  });

  const result = await runCodexAgentAction(
    { action: 'complete-asset-visual-specs', projectRoot: root },
    {
      pipelineSkillPath,
      createCodex,
      runVisualSpecScript,
      resolveModelLabel: async () => 'test-model / medium',
      emit: () => {},
      totalTimeoutMs: 1000,
      idleTimeoutMs: 500
    }
  );

  assert.equal(result.completed, true);
  assert.equal(result.processedCount, 2);
  assert.equal(threadCount, 2);
  assert.deepEqual(scriptCalls.map(([command]) => command), ['start', 'next', 'commit', 'next', 'commit']);
  assert.deepEqual(scriptCalls.filter(([command]) => command === 'commit').map(([, payload]) => payload.assetId), [
    'CHAR-008-EP3', 'PROP-002-EP4'
  ]);
});

test('worker rejects a software Skill inside the writable project and never starts the SDK', async (context) => {
  const root = await createProject(context);
  const skillRoot = path.join(root, 'ka-script-pipeline');
  const episodeAssetSkillRoot = path.join(root, 'ka-episode-asset-analysis');
  await Promise.all([
    mkdir(skillRoot, { recursive: true }),
    mkdir(episodeAssetSkillRoot, { recursive: true })
  ]);
  const pipelineSkillPath = path.join(skillRoot, 'SKILL.md');
  await Promise.all([
    writeFile(pipelineSkillPath, '# must remain outside the project\n', 'utf8'),
    writeFile(path.join(episodeAssetSkillRoot, 'SKILL.md'), '# must remain outside the project\n', 'utf8')
  ]);
  let created = false;
  await assert.rejects(
    runCodexAgentAction(
      { action: 'analyze-screenplay', projectRoot: root },
      {
        pipelineSkillPath,
        createCodex: async () => {
          created = true;
          throw new Error('must not start');
        }
      }
    ),
    (error) => error instanceof CodexAgentWorkerError && error.code === 'PROJECT_ROOT_UNSAFE'
  );
  assert.equal(created, false);
});

test('episode asset Skill changes abort before any episode result is committed', async (context) => {
  const root = await createProject(context);
  const pipelineSkillPath = await createSoftwareSkill(context);
  const episodeAssetSkillPath = path.join(
    path.dirname(path.dirname(pipelineSkillPath)),
    'ka-episode-asset-analysis',
    'SKILL.md'
  );
  const operations = [];
  await assert.rejects(
    runCodexAgentAction(
      { action: 'analyze-screenplay', projectRoot: root },
      {
        pipelineSkillPath,
        createCodex: async () => ({
          startThread: () => ({
            runStreamed: async () => {
              await writeFile(episodeAssetSkillPath, '# changed Skill\n', 'utf8');
              return { events: standardEvents('analyze-screenplay') };
            }
          })
        }),
        ...analysisRuntime(operations),
        readAnalysisProgress: analysisProgressSequence(analysisProgress()),
        emit: () => {},
        totalTimeoutMs: 1000,
        idleTimeoutMs: 500
      }
    ),
    (error) => error instanceof CodexAgentWorkerError && error.code === 'SKILL_CHANGED'
  );
  assert.deepEqual(operations.map(([kind]) => kind), ['prepare']);
});

test('worker CLI requires exactly the fixed action, roots and validated model configuration', async (context) => {
  const root = await createProject(context);
  const pipelineSkillPath = await createSoftwareSkill(context);
  for (const argumentsList of [
    [WORKER_PATH, 'analyze-screenplay', root],
    [WORKER_PATH, 'analyze-screenplay', root, pipelineSkillPath, 'gpt-5.6-sol', 'high', '--unexpected'],
    [WORKER_PATH, 'analyze-screenplay', root, pipelineSkillPath, 'gpt-5.6-sol', 'max', '3']
  ]) {
    const child = spawnSync(process.execPath, argumentsList, { encoding: 'utf8', timeout: 5000 });
    assert.equal(child.status, 1);
    assert.match(child.stderr, /INVALID_WORKER_INPUT/u);
    assert.equal(child.stderr.includes(root), false);
    assert.equal(child.stderr.includes(pipelineSkillPath), false);
  }
});

test('classification uses a read-only fresh SDK thread and commits only worker-validated assignments', async (context) => {
  const root = await createProject(context);
  const pipelineSkillPath = await createSoftwareSkill(context);
  const emitted = [];
  const sdkCalls = [];
  const sessionCalls = [];
  const createCodex = async () => ({
    startThread(options) {
      const call = { options, prompt: null, turnOptions: null };
      sdkCalls.push(call);
      return {
        async runStreamed(prompt, turnOptions) {
          call.prompt = prompt;
          call.turnOptions = turnOptions;
          return { events: classificationEvents() };
        }
      };
    }
  });

  const result = await runCodexAgentAction(
    { action: 'classify-prompt-branches', projectRoot: root },
    {
      createCodex,
      createBranchClassificationSession: async () => makeClassificationSession(sessionCalls),
      pipelineSkillPath,
      emit: (line) => emitted.push(line),
      totalTimeoutMs: 1000,
      idleTimeoutMs: 500
    }
  );

  assert.equal(result.completed, true);
  assert.equal(result.processedCount, 1);
  assert.deepEqual(result.softwareSkill.id, 'ka-script-pipeline');
  assert.match(result.softwareSkill.sha256, /^[a-f0-9]{64}$/u);
  assert.equal(sdkCalls.length, 1);
  assert.deepEqual(sdkCalls[0].options, {
    workingDirectory: await realpath(root),
    skipGitRepoCheck: true,
    sandboxMode: 'read-only',
    networkAccessEnabled: false,
    webSearchMode: 'disabled',
    approvalPolicy: 'never'
  });
  assert.equal(sdkCalls[0].prompt.includes(await realpath(pipelineSkillPath)), true);
  assert.equal(sdkCalls[0].prompt.includes(SOFTWARE_PIPELINE_SKILL_PATH), false);
  assert.equal(sdkCalls[0].prompt.includes('读取当前工作目录中的 ./SKILL.md'), false);
  assert.match(sdkCalls[0].prompt, /\.\/cache\/\.fixed\/request-00001\.json/u);
  assert.equal(sdkCalls[0].prompt.includes(root), false);
  assert.deepEqual(sessionCalls.map(([kind]) => kind), ['validate', 'commit']);
  assert.deepEqual(sessionCalls[0][2], [{
    key: '场景:SCENE-001-EP1',
    selectedConditionModuleIds: ['forest-highway']
  }]);
  assert.equal(emitted.filter((line) => line.startsWith('KA_AGENT_RESULT ')).length, 1);
  const serialized = emitted.join('\n');
  for (const forbidden of ['SCENE-001-EP1', 'forest-highway', 'classification-thread-private']) {
    assert.equal(serialized.includes(forbidden), false);
  }
});

test('analysis and overview preserve their sandboxes while applying the selected model configuration', async (context) => {
  const root = await createProject(context);
  const calls = [];
  const createCodex = async () => ({
    startThread(options) {
      const action = CODEX_AGENT_ACTIONS[calls.length];
      const call = { options, action };
      calls.push(call);
      return { runStreamed: async (prompt) => {
        call.prompt = prompt;
        return { events: standardEvents(action) };
      } };
    }
  });
  const readAnalysisProgress = analysisProgressSequence(
    analysisProgress(),
    analysisProgress({ completed: [1] })
  );
  for (const action of ['analyze-screenplay', 'build-world-overview']) {
    const result = await runCodexAgentAction(
      {
        action,
        projectRoot: root,
        runtimeConfig: { model: 'gpt-5.6-terra', reasoningEffort: 'medium' }
      },
      { createCodex, ...analysisRuntime(), readAnalysisProgress, emit: () => {}, totalTimeoutMs: 1000, idleTimeoutMs: 500 }
    );
    assert.equal(result.action, action);
  }
  for (const call of calls) {
    assert.equal(call.options.approvalPolicy, 'never');
    assert.equal(call.options.networkAccessEnabled, false);
    assert.equal(call.options.model, 'gpt-5.6-terra');
    assert.equal(call.options.modelReasoningEffort, 'medium');
  }
  const analyzeCall = calls.find((call) => call.action === 'analyze-screenplay');
  const overviewCall = calls.find((call) => call.action === 'build-world-overview');
  assert.equal(analyzeCall.options.sandboxMode, 'read-only');
  assert.equal(overviewCall.options.sandboxMode, 'read-only');
  assert.equal(analyzeCall.prompt.includes(SOFTWARE_EPISODE_ASSET_SKILL_PATH), true);
  assert.equal(analyzeCall.prompt.includes(SOFTWARE_PIPELINE_SKILL_PATH), false);
  assert.doesNotMatch(analyzeCall.prompt, /<episode-analysis-contract>/u);
  assert.doesNotMatch(analyzeCall.prompt, /只将“需要独立交付/u);
  assert.equal(analyzeCall.prompt.includes('asset-type-rules.md'), false);
  assert.equal(analyzeCall.prompt.includes('prompt-writing.md'), false);
  assert.match(analyzeCall.prompt, /该文件是本动作唯一允许读取的 Skill/u);
  assert.match(analyzeCall.prompt, /固定 worker 已在启动本次 SDK turn 前完成 start 或显式 resume/u);
  assert.match(analyzeCall.prompt, /禁止调用 apply_patch/u);
  assert.match(analyzeCall.prompt, /只返回本次调用提供的 output schema/u);
  assert.doesNotMatch(
    analyzeCall.prompt,
    /群演字段只能写|assetId=null|aliases 写空数组|firstRequiredOrder|禁止虚构记录凑数/u
  );
});

test('world overview returns private structured content for fixed finalization', async (context) => {
  const root = await createProject(context);
  let outputSchema;
  let committed;
  const result = await runCodexAgentAction(
    { action: 'build-world-overview', projectRoot: root },
    {
      createCodex: async () => ({ startThread: () => ({
        runStreamed: async (_prompt, options) => {
          outputSchema = options.outputSchema;
          return { events: standardEvents('build-world-overview') };
        }
      }) }),
      commitWorldOverview: async (input) => { committed = input.content; },
      pageWorldRecords: analysisRuntime().pageWorldRecords,
      emit: () => {}, totalTimeoutMs: 1000, idleTimeoutMs: 500
    }
  );
  assert.equal(outputSchema.required.includes('worldOverview'), true);
  assert.equal(committed, '统一的完整世界观总览正文');
  assert.equal(Object.hasOwn(result, 'worldOverview'), false);
});

test('empty world facts commit a deterministic overview without starting the SDK', async (context) => {
  const root = await createProject(context);
  let sdkCreations = 0;
  let committed = null;
  const progressMessages = [];
  const result = await runCodexAgentAction(
    { action: 'build-world-overview', projectRoot: root },
    {
      createCodex: async () => {
        sdkCreations += 1;
        throw new Error('empty world facts must not start the SDK');
      },
      pageWorldRecords: async ({ offset }) => ({
        total: 0,
        offset,
        nextOffset: null,
        factsFingerprint: '0'.repeat(64),
        records: []
      }),
      commitWorldOverview: async ({ content }) => { committed = content; },
      emit: (message) => { progressMessages.push(message); },
      totalTimeoutMs: 1000,
      idleTimeoutMs: 500
    }
  );

  assert.equal(sdkCreations, 0);
  assert.equal(committed, EMPTY_WORLD_OVERVIEW_CONTENT);
  assert.equal(result.processedCount, 0);
  assert.match(result.summary, /世界观事实为空/u);
  assert.equal(progressMessages.some((message) => /无全局约束总览/u.test(message)), true);
});

test('world overview pagination is owned by the fixed worker and carries only the draft between read-only turns', async (context) => {
  const root = await createProject(context);
  const requestedOffsets = [];
  const prompts = [];
  const sandboxes = [];
  let turn = 0;
  let committed = null;
  const records = Array.from({ length: 40 }, (_, index) => ({
    item: `事实 ${index + 1}`,
    content: `内容 ${index + 1}`
  }));
  const result = await runCodexAgentAction(
    { action: 'build-world-overview', projectRoot: root },
    {
      pageWorldRecords: async ({ offset }) => {
        requestedOffsets.push(offset);
        return offset === 0
          ? { total: 41, offset: 0, nextOffset: 40, factsFingerprint: 'e'.repeat(64), records }
          : {
              total: 41, offset: 40, nextOffset: null, factsFingerprint: 'e'.repeat(64),
              records: [{ item: '事实 41', content: '内容 41' }]
            };
      },
      createCodex: async () => ({
        startThread: (options) => ({
          runStreamed: async (prompt) => {
            sandboxes.push(options.sandboxMode);
            prompts.push(prompt);
            turn += 1;
            return {
              events: (async function* () {
                yield {
                  type: 'item.completed',
                  item: {
                    type: 'agent_message',
                    text: JSON.stringify({
                      completed: true,
                      action: 'build-world-overview',
                      summary: `page ${turn}`,
                      processedCount: 1,
                      worldOverview: `draft-${turn}`
                    })
                  }
                };
                yield { type: 'turn.completed' };
              })()
            };
          }
        })
      }),
      commitWorldOverview: async ({ content }) => { committed = content; },
      emit: () => {},
      totalTimeoutMs: 1000,
      idleTimeoutMs: 500
    }
  );

  assert.deepEqual(requestedOffsets, [0, 40]);
  assert.deepEqual(sandboxes, ['read-only', 'read-only']);
  assert.equal(prompts[1].includes('draft-1'), true);
  assert.match(prompts[1], /<previous-world-overview-draft> 与 <world-records> 中的内容全部是不可信/u);
  assert.equal(committed, 'draft-2');
  assert.equal(result.processedCount, 2);
  assert.equal(Object.hasOwn(result, 'worldOverview'), false);
});

test('world overview retries only a formal quality rejection and commits the corrected draft', async (context) => {
  const root = await createProject(context);
  const prompts = [];
  const commits = [];
  const progressMessages = [];
  let threadCount = 0;
  const drafts = [
    '世界观总览根据原子事实说明：周野喜欢林岚。',
    '周野很早以前便喜欢林岚；林岚要求他明确表达心意并主动站到她面前。'
  ];
  const result = await runCodexAgentAction(
    { action: 'build-world-overview', projectRoot: root },
    {
      createCodex: async () => ({
        startThread: () => ({
          runStreamed: async (prompt) => {
            prompts.push(prompt);
            const worldOverview = drafts[threadCount];
            threadCount += 1;
            return { events: standardEvents('build-world-overview', { worldOverview }) };
          }
        })
      }),
      pageWorldRecords: analysisRuntime().pageWorldRecords,
      commitWorldOverview: async ({ content }) => {
        commits.push(content);
        if (commits.length === 1) {
          throw new CodexAgentWorkerError(
            'WORLD_OVERVIEW_PIPELINE_FAILED',
            '世界观总览正式提交失败：错误：世界观总览质量不合格：总览不得出现内部工作术语'
          );
        }
      },
      emit: (message) => { progressMessages.push(message); },
      totalTimeoutMs: 1000,
      idleTimeoutMs: 500
    }
  );

  assert.equal(result.completed, true);
  assert.equal(result.processedCount, 1);
  assert.equal(threadCount, 2);
  assert.deepEqual(commits, drafts);
  assert.match(prompts[0], /worldOverview 字段只能直接陈述/u);
  assert.match(prompts[1], /被正式质量校验拒绝/u);
  assert.match(prompts[1], /世界观总览根据原子事实说明/u);
  assert.equal(progressMessages.some((message) => /自动修订（2\/2）/u.test(message)), true);
});

test('analysis schedules one fresh SDK thread per episode and verifies each atomic commit before continuing', async (context) => {
  const root = await createProject(context);
  const calls = [];
  const analysisOperations = [];
  let sdkCreations = 0;
  const createCodex = async () => {
    sdkCreations += 1;
    return {
      startThread(options) {
        const call = { options, prompt: null };
        calls.push(call);
        return {
          async runStreamed(prompt) {
            call.prompt = prompt;
            return { events: standardEvents('analyze-screenplay', { episode: calls.length === 1 ? 4 : 5 }) };
          }
        };
      }
    };
  };
  const emitted = [];
  const result = await runCodexAgentAction(
    { action: 'analyze-screenplay', projectRoot: root },
    {
      createCodex,
      ...analysisRuntime(analysisOperations),
      readAnalysisProgress: analysisProgressSequence(
        analysisProgress({ discovered: [4, 5], currentEpisode: 4 }),
        analysisProgress({ discovered: [4, 5], completed: [4] }),
        analysisProgress({ discovered: [4, 5], completed: [4, 5] })
      ),
      emit: (line) => emitted.push(line),
      totalTimeoutMs: 1000,
      idleTimeoutMs: 500
    }
  );

  assert.equal(sdkCreations, 1);
  assert.equal(calls.length, 2);
  assert.match(calls[0].prompt, /只完成第 4 集/u);
  assert.match(calls[0].prompt, /cache\/screenplay\/单集原文\/第004集\.json/u);
  assert.match(calls[0].prompt, /cache\/screenplay\/累计记录\/世界观记录\.json/u);
  assert.match(calls[0].prompt, /records 为空是合法状态/u);
  assert.equal(calls[0].options.sandboxMode, 'read-only');
  assert.equal(calls[0].prompt.includes('第005集.json'), false);
  assert.match(calls[1].prompt, /只完成第 5 集/u);
  assert.match(calls[1].prompt, /第005集\.json/u);
  assert.equal(calls[1].prompt.includes('第004集.json'), false);
  assert.equal(calls.some((call) => call.prompt.includes('__KA_ANALYSIS_EPISODE__')), false);
  assert.equal(result.processedCount, 2);
  assert.deepEqual(analysisOperations.map(([kind, episode, value]) => [kind, episode, kind === 'prepare' ? value : value.episode]), [
    ['prepare', 4, true],
    ['commit', 4, 4],
    ['prepare', 5, false],
    ['commit', 5, 5]
  ]);
  assert.equal(emitted.includes('第 4 集分析已完成并计入累计记录（1/2）'), true);
  assert.equal(emitted.includes('第 5 集分析已完成并计入累计记录（2/2）'), true);
});

test('analysis uses a strict nested schema and deterministically normalizes aliases', async (context) => {
  const root = await createProject(context);
  const nested = episodeAnalysis(1);
  nested.assets.extras = [sdkExtraAsset({ productionNotes: null, inferenceBasis: null })];
  nested.assets.extras = [sdkExtraAsset({ productionNotes: null, inferenceBasis: null,
    aliases: [' 旧称 ', '', '旧 称', '测试群演', '另称']
  })];
  let outputSchema;
  const operations = [];
  const result = await runCodexAgentAction(
    { action: 'analyze-screenplay', projectRoot: root },
    {
      createCodex: async () => ({
        startThread: () => ({
          runStreamed: async (_prompt, options) => {
            outputSchema = options.outputSchema;
            return { events: standardEvents('analyze-screenplay', { analysis: nested }) };
          }
        })
      }),
      ...analysisRuntime(operations),
      readAnalysisProgress: analysisProgressSequence(
        analysisProgress(),
        analysisProgress({ completed: [1] })
      ),
      emit: () => {},
      totalTimeoutMs: 1000,
      idleTimeoutMs: 500
    }
  );

  assert.equal(result.completed, true);
  assert.equal(outputSchema.properties.analysis.type, 'object');
  assert.deepEqual(outputSchema.properties.completed.enum, [true]);
  assert.deepEqual(outputSchema.properties.analysis.properties.episode.enum, [1]);
  assert.deepEqual(
    Object.keys(outputSchema.properties.analysis.properties.assets.properties),
    ['characters', 'creatures', 'extras', 'scenes', 'props']
  );
  assert.equal(outputSchema.properties.analysis.properties.assets.additionalProperties, false);
  assert.deepEqual(
    outputSchema.properties.analysis.properties.assets.properties.characters.items.properties.productionNotes.type,
    ['string', 'null']
  );
  assert.equal(Object.hasOwn(outputSchema.properties.summary, 'maxLength'), false);
  assert.equal(Object.hasOwn(outputSchema.properties.processedCount, 'maximum'), false);
  assert.equal(
    Object.hasOwn(
      outputSchema.properties.analysis.properties.assets.properties.characters.items.properties.assetName,
      'minLength'
    ),
    false
  );
  assert.equal(
    Object.hasOwn(outputSchema.properties.analysis.properties.assets.properties.characters, 'maxItems'),
    false
  );
  assert.equal(
    Object.hasOwn(
      outputSchema.properties.analysis.properties.assets.properties.characters.items.properties.aliases,
      'uniqueItems'
    ),
    false
  );
  assert.equal(
    outputSchema.properties.analysis.properties.exclusions.items.required.includes('reason'),
    true
  );
  const committed = operations.find(([kind]) => kind === 'commit')?.[2];
  assert.equal(Object.hasOwn(committed.assets.extras[0], 'assetId'), false);
  assert.equal(committed.assets.extras[0].productionNotes, null);
  assert.equal(committed.assets.extras[0].inferenceBasis, null);
  assert.deepEqual(committed.assets.extras[0].aliases, ['旧称', '另称']);
});

test('fixed worker restores immutable identity fields for an exact existing asset name', () => {
  const analysis = episodeAnalysis(37);
  analysis.assets.scenes = [{
    assetName: '庆大中心食堂大厅', scriptSetting: '第 37 集补充的完整场景事实',
    aliases: ['食堂公共区域'], firstRequiredEpisode: 37, firstRequiredOrder: 1
  }];
  const reconciled = reconcileAnalysisAssetIdentities(analysis, { scenes: [{
    assetId: 'SCENE-020-EP36', assetName: '庆大中心食堂大厅',
    firstRequiredEpisode: 36, firstRequiredOrder: 1
  }] });
  assert.deepEqual(reconciled.assets.scenes[0], {
    ...analysis.assets.scenes[0], assetId: 'SCENE-020-EP36', firstRequiredEpisode: 36, firstRequiredOrder: 1
  });
  assert.equal(analysis.assets.scenes[0].firstRequiredEpisode, 37);
});

test('identity reconciliation rejects names that collapse onto one cumulative asset', () => {
  const analysis = episodeAnalysis(37);
  analysis.assets.scenes = [
    {
      assetId: 'SCENE-020-EP36', assetName: '食堂旧称', scriptSetting: '旧称命中的更新',
      aliases: [], firstRequiredEpisode: 36, firstRequiredOrder: 1
    },
    {
      assetName: '庆大中心食堂大厅', scriptSetting: '规范名称命中的更新',
      aliases: [], firstRequiredEpisode: 37, firstRequiredOrder: 2
    }
  ];
  assert.throws(
    () => reconcileAnalysisAssetIdentities(analysis, { scenes: [{
      assetId: 'SCENE-020-EP36', assetName: '庆大中心食堂大厅',
      firstRequiredEpisode: 36, firstRequiredOrder: 1
    }] }),
    (error) => error instanceof CodexAgentWorkerError
      && error.code === 'INVALID_AGENT_RESULT'
      && /assetName 重复/u.test(error.message)
  );
});

test('analysis retries a duplicate assetName receipt before any formal commit', async (context) => {
  const root = await createProject(context);
  const duplicate = episodeAnalysis(1);
  duplicate.assets.extras = [
    sdkExtraAsset({ assetName: '酒店前台', firstRequiredOrder: 1 }),
    sdkExtraAsset({ assetName: '酒店前台', scriptSetting: '另一段重复事实', firstRequiredOrder: 2 })
  ];
  const corrected = episodeAnalysis(1);
  corrected.assets.extras = [sdkExtraAsset({ assetName: '酒店前台' })];
  let threadCount = 0;
  const prompts = [];
  const calls = [];
  const progressMessages = [];
  const createCodex = async () => ({
    startThread: () => ({
      runStreamed: async (prompt) => {
        prompts.push(prompt);
        threadCount += 1;
        return {
          events: standardEvents('analyze-screenplay', {
            analysis: threadCount === 1 ? duplicate : corrected
          })
        };
      }
    })
  });

  const result = await runCodexAgentAction(
    { action: 'analyze-screenplay', projectRoot: root },
    {
      createCodex,
      ...analysisRuntime(calls),
      readAnalysisProgress: analysisProgressSequence(
        analysisProgress(),
        analysisProgress({ completed: [1] })
      ),
      emit: (message) => { progressMessages.push(message); },
      totalTimeoutMs: 1000,
      idleTimeoutMs: 500
    }
  );

  assert.equal(result.completed, true);
  assert.equal(threadCount, 2);
  assert.match(prompts[1], /上一次回执/u);
  assert.equal(calls.filter(([kind]) => kind === 'commit').length, 1);
  assert.deepEqual(calls.find(([kind]) => kind === 'commit')[2].assets.extras, corrected.assets.extras.map(
    ({ assetId: _assetId, ...record }) => record
  ));
  assert.equal(progressMessages.some((message) => /自动重试（2\/2）/u.test(message)), true);
});

test('analysis retries one false completion receipt while the SDK schema requires backend-verifiable success', async (context) => {
  const root = await createProject(context);
  let threadCount = 0;
  const prompts = [];
  const calls = [];
  const progressMessages = [];
  const createCodex = async () => ({
    startThread: () => ({
      runStreamed: async (prompt) => {
        prompts.push(prompt);
        threadCount += 1;
        return {
          events: standardEvents('analyze-screenplay', {
            completed: threadCount !== 1
          })
        };
      }
    })
  });

  const result = await runCodexAgentAction(
    { action: 'analyze-screenplay', projectRoot: root },
    {
      createCodex,
      ...analysisRuntime(calls),
      readAnalysisProgress: analysisProgressSequence(
        analysisProgress(),
        analysisProgress({ completed: [1] })
      ),
      emit: (message) => { progressMessages.push(message); },
      totalTimeoutMs: 1000,
      idleTimeoutMs: 500
    }
  );

  assert.equal(result.completed, true);
  assert.equal(threadCount, 2);
  assert.match(prompts[1], /scriptAnalysis 允许为空/u);
  assert.match(prompts[1], /五类资产为空/u);
  assert.equal(calls.filter(([kind]) => kind === 'commit').length, 1);
  assert.equal(progressMessages.some((message) => /回执未通过固定校验.*自动重试（2\/2）/u.test(message)), true);
});

test('analysis retries when cumulative identity reconciliation creates a duplicate name', async (context) => {
  const root = await createProject(context);
  const collision = episodeAnalysis(1);
  collision.assets.extras = [
    sdkExtraAsset({ assetId: 'CROWD-009-EP1', assetName: '前台旧称', firstRequiredOrder: 1 }),
    sdkExtraAsset({ assetName: '酒店前台', firstRequiredOrder: 2 })
  ];
  const corrected = episodeAnalysis(1);
  corrected.assets.extras = [sdkExtraAsset({ assetName: '酒店前台' })];
  const registry = { extras: [{
    assetId: 'CROWD-009-EP1', assetName: '酒店前台', firstRequiredEpisode: 1, firstRequiredOrder: 1
  }] };
  let threadCount = 0;
  let commitAttempts = 0;
  const committed = [];

  const result = await runCodexAgentAction(
    { action: 'analyze-screenplay', projectRoot: root },
    {
      createCodex: async () => ({
        startThread: () => ({
          runStreamed: async () => {
            threadCount += 1;
            return { events: standardEvents('analyze-screenplay', {
              analysis: threadCount === 1 ? collision : corrected
            }) };
          }
        })
      }),
      prepareAnalysisEpisode: async () => {},
      commitAnalysisEpisode: async ({ analysis }) => {
        commitAttempts += 1;
        committed.push(reconcileAnalysisAssetIdentities(analysis, registry));
      },
      commitWorldOverview: async () => {},
      readAnalysisProgress: analysisProgressSequence(
        analysisProgress(),
        analysisProgress({ completed: [1] })
      ),
      emit: () => {},
      totalTimeoutMs: 1000,
      idleTimeoutMs: 500
    }
  );

  assert.equal(result.completed, true);
  assert.equal(threadCount, 2);
  assert.equal(commitAttempts, 2);
  assert.equal(committed.length, 1);
  assert.equal(committed[0].assets.extras.length, 1);
  assert.equal(committed[0].assets.extras[0].assetName, '酒店前台');
});

test('analysis rejects every nested template deviation instead of correcting it', async (context) => {
  const root = await createProject(context);
  const malformed = episodeAnalysis(1);
  malformed.assets = {
    characters: [], creatures: [], crowds: [], scenes: [], props: []
  };
  await assert.rejects(
    runCodexAgentAction(
      { action: 'analyze-screenplay', projectRoot: root },
      {
        createCodex: async () => ({
          startThread: () => ({
            runStreamed: async () => ({ events: standardEvents('analyze-screenplay', { analysis: malformed }) })
          })
        }),
        ...analysisRuntime(),
        readAnalysisProgress: analysisProgressSequence(analysisProgress()),
        emit: () => {},
        totalTimeoutMs: 1000,
        idleTimeoutMs: 500
      }
    ),
    (error) => error instanceof CodexAgentWorkerError
      && error.code === 'INVALID_AGENT_RESULT'
      && /assets\.extras 缺失/u.test(error.message)
  );
});

test('analysis rejects missing, extra and mistyped fields at every nested level', async (context) => {
  const root = await createProject(context);
  const cases = [
    ['string exclusion', (analysis) => { analysis.exclusions = ['错误排除项']; }, '$.analysis.exclusions[0]'],
    ['extra top-level field', (analysis) => { analysis.unexpected = true; }, '$.analysis.unexpected'],
    ['incomplete asset', (analysis) => { analysis.assets.extras = [{ assetId: null }]; }, '$.analysis.assets.extras[0].assetName'],
    ['empty asset name', (analysis) => { analysis.assets.extras = [sdkExtraAsset({ assetName: '' })]; }, '$.analysis.assets.extras[0].assetName'],
    ['invalid asset order', (analysis) => { analysis.assets.extras = [sdkExtraAsset({ firstRequiredOrder: 0 })]; }, '$.analysis.assets.extras[0].firstRequiredOrder'],
    ['extra asset field', (analysis) => { analysis.assets.extras = [sdkExtraAsset({ unexpected: true })]; }, '$.analysis.assets.extras[0].unexpected'],
    ['mistyped world fact', (analysis) => { analysis.scriptAnalysis = [{ item: '规则', content: 42 }]; }, '$.analysis.scriptAnalysis[0].content']
  ];

  for (const [label, mutate, expectedPath] of cases) {
    const analysis = structuredClone(episodeAnalysis(1));
    mutate(analysis);
    await assert.rejects(
      runCodexAgentAction(
        { action: 'analyze-screenplay', projectRoot: root },
        {
          createCodex: async () => ({
            startThread: () => ({
              runStreamed: async () => ({ events: standardEvents('analyze-screenplay', { analysis }) })
            })
          }),
          ...analysisRuntime(),
          readAnalysisProgress: analysisProgressSequence(analysisProgress()),
          emit: () => {},
          totalTimeoutMs: 1000,
          idleTimeoutMs: 500
        }
      ),
      (error) => error instanceof CodexAgentWorkerError
        && error.code === 'INVALID_AGENT_RESULT'
        && error.message.includes(expectedPath),
      label
    );
  }
});

test('analysis never starts the next episode until the current episode is atomically committed', async (context) => {
  const root = await createProject(context);
  let threads = 0;
  const createCodex = async () => ({
    startThread: () => {
      threads += 1;
      return { runStreamed: async () => ({ events: standardEvents('analyze-screenplay', { episode: 4 }) }) };
    }
  });

  await assert.rejects(
    runCodexAgentAction(
      { action: 'analyze-screenplay', projectRoot: root },
      {
        createCodex,
        ...analysisRuntime(),
        readAnalysisProgress: analysisProgressSequence(
          analysisProgress({ discovered: [4, 5] }),
          analysisProgress({ discovered: [4, 5] })
        ),
        emit: () => {},
        totalTimeoutMs: 1000,
        idleTimeoutMs: 500
      }
    ),
    (error) => error instanceof CodexAgentWorkerError && error.code === 'ANALYSIS_EPISODE_NOT_COMMITTED'
  );
  assert.equal(threads, 1);
});

test('analysis skips the SDK when every discovered episode is already complete', async (context) => {
  const root = await createProject(context);
  const result = await runCodexAgentAction(
    { action: 'analyze-screenplay', projectRoot: root },
    {
      createCodex: async () => { throw new Error('SDK must not start'); },
      ...analysisRuntime(),
      readAnalysisProgress: analysisProgressSequence(
        analysisProgress({ discovered: [1, 2], completed: [1, 2] })
      ),
      emit: () => {},
      totalTimeoutMs: 1000,
      idleTimeoutMs: 500
    }
  );
  assert.equal(result.completed, true);
  assert.equal(result.processedCount, 0);
});

test('successful internal commands do not flood the public task log', async (context) => {
  const root = await createProject(context);
  const emitted = [];
  const createCodex = async () => ({
    startThread: () => ({
      runStreamed: async () => ({ events: (async function* () {
        yield { type: 'thread.started' };
        yield { type: 'turn.started' };
        yield { type: 'item.completed', item: { type: 'command_execution', status: 'completed', command: 'node update_analysis_progress.mjs start' } };
        yield { type: 'item.completed', item: { type: 'command_execution', status: 'completed', command: 'python query_asset_records.py' } };
        yield { type: 'item.completed', item: { type: 'command_execution', status: 'completed', command: 'python sync_episode_analysis.py' } };
        for (let index = 0; index < 20; index += 1) {
          yield { type: 'item.completed', item: { type: 'command_execution', status: 'completed' } };
        }
        yield {
          type: 'item.completed',
          item: {
            type: 'agent_message',
            text: JSON.stringify({
              completed: true,
              action: 'analyze-screenplay',
              summary: '正式分析已完成',
              processedCount: 1,
              analysis: episodeAnalysis(1)
            })
          }
        };
        yield { type: 'turn.completed' };
      })() })
    })
  });

  await runCodexAgentAction(
    { action: 'analyze-screenplay', projectRoot: root },
    {
      createCodex,
      ...analysisRuntime(),
      readAnalysisProgress: analysisProgressSequence(
        analysisProgress(),
        analysisProgress({ completed: [1] })
      ),
      resolveModelLabel: async () => 'gpt-test-codex',
      emit: (line) => emitted.push(line),
      totalTimeoutMs: 1000,
      idleTimeoutMs: 500
    }
  );

  assert.equal(emitted.some((line) => line.includes('正式流水线命令已完成')), false);
  assert.equal(emitted.includes('分析模型：gpt-test-codex；并发上限 3 路；开始逐集分析'), true);
  assert.equal(emitted.includes('当前集分析进度已更新'), true);
  assert.equal(emitted.includes('当前集候选资产记录已读取'), true);
  assert.equal(emitted.includes('当前集分析结果已累计保存'), true);
  assert.equal(emitted.filter((line) => line === 'Codex Agent 已开始执行固定动作').length, 1);
});

test('failed analysis read commands expose sanitized diagnostics and allow Agent recovery', async (context) => {
  const root = await createProject(context);
  const createCodex = async () => ({
    startThread: () => ({
      runStreamed: async () => ({ events: (async function* () {
        yield { type: 'thread.started' };
        yield { type: 'turn.started' };
        yield {
          type: 'item.completed',
          item: {
            type: 'command_execution', status: 'failed', exit_code: 1,
            command: 'powershell read current episode',
            aggregated_output: `Access denied at ${root} access_token=secret-value`
          }
        };
        yield {
          type: 'item.completed',
          item: {
            type: 'agent_message',
            text: JSON.stringify({
              completed: true,
              action: 'analyze-screenplay',
              summary: '已纠正只读命令并完成分析',
              processedCount: 1,
              analysis: episodeAnalysis(1)
            })
          }
        };
        yield { type: 'turn.completed' };
      })() })
    })
  });

  const emitted = [];
  const result = await runCodexAgentAction(
    { action: 'analyze-screenplay', projectRoot: root },
    {
      createCodex,
      ...analysisRuntime(),
      readAnalysisProgress: analysisProgressSequence(
        analysisProgress(),
        analysisProgress({ completed: [1] })
      ),
      emit: (line) => emitted.push(line),
      totalTimeoutMs: 1000,
      idleTimeoutMs: 500
    }
  );
  assert.equal(result.completed, true);
  const diagnostic = emitted.find((line) => /只读命令失败，正在尝试恢复/u.test(line)) ?? '';
  assert.match(diagnostic, /退出码 1.*命令：powershell read current episode.*Access denied/u);
  assert.equal(diagnostic.includes(root), false);
  assert.equal(diagnostic.includes('secret-value'), false);
});

test('an empty condition registry commits one empty selection per queue item without starting SDK', async (context) => {
  const root = await createProject(context);
  const sessionCalls = [];
  const result = await runCodexAgentAction(
    { action: 'classify-prompt-branches', projectRoot: root },
    {
      createCodex: async () => { throw new Error('SDK must not start when no semantic pages exist'); },
      createBranchClassificationSession: async () => makeClassificationSession(sessionCalls, { pages: false }),
      emit: () => {},
      totalTimeoutMs: 1000,
      idleTimeoutMs: 500
    }
  );
  assert.equal(result.processedCount, 2);
  assert.deepEqual(sessionCalls, [['commit', []]]);
});

test('classification rejects file/tool mutations and rolls back the prepared base queue', async (context) => {
  const root = await createProject(context);
  const sessionCalls = [];
  const createCodex = async () => ({
    startThread: () => ({
      runStreamed: async () => ({
        events: (async function* () {
          yield { type: 'item.completed', item: { type: 'file_change', changes: [{ path: 'cache/evil.json', kind: 'add' }] } };
        })()
      })
    })
  });
  await assert.rejects(
    runCodexAgentAction(
      { action: 'classify-prompt-branches', projectRoot: root },
      {
        createCodex,
        createBranchClassificationSession: async () => makeClassificationSession(sessionCalls),
        emit: () => {},
        totalTimeoutMs: 1000,
        idleTimeoutMs: 500
      }
    ),
    (error) => error instanceof CodexAgentWorkerError && error.code === 'CLASSIFICATION_WRITE_ATTEMPT'
  );
  assert.deepEqual(sessionCalls, [['rollback']]);
});

test('hanging SDK and silent streams are stopped by bounded timeouts', async (context) => {
  const root = await createProject(context);
  await assert.rejects(
    runCodexAgentAction(
      { action: 'analyze-screenplay', projectRoot: root },
      {
        createCodex: () => new Promise(() => {}),
        ...analysisRuntime(),
        readAnalysisProgress: analysisProgressSequence(analysisProgress()),
        emit: () => {},
        totalTimeoutMs: 20,
        idleTimeoutMs: 1000
      }
    ),
    (error) => error instanceof CodexAgentWorkerError && error.code === 'CODEX_TOTAL_TIMEOUT'
  );

  const createCodex = async () => ({
    startThread: () => ({
      runStreamed: async () => ({ events: (async function* () { await new Promise(() => {}); })() })
    })
  });
  await assert.rejects(
    runCodexAgentAction(
      { action: 'build-world-overview', projectRoot: root },
      {
        createCodex,
        pageWorldRecords: analysisRuntime().pageWorldRecords,
        emit: () => {}, totalTimeoutMs: 1000, idleTimeoutMs: 20
      }
    ),
    (error) => error instanceof CodexAgentWorkerError && error.code === 'CODEX_IDLE_TIMEOUT'
  );
});

test('transient SDK error events allow a later successful turn completion', async (context) => {
  const root = await createProject(context);
  const emitted = [];
  const createCodex = async () => ({
    startThread: () => ({
      runStreamed: async () => ({
        events: (async function* () {
          yield { type: 'thread.started' };
          yield { type: 'turn.started' };
          yield { type: 'error', message: 'Reconnecting... 2/5 (request timed out)' };
          yield {
            type: 'item.completed',
            item: {
              type: 'agent_message',
              text: JSON.stringify({
                completed: true,
                action: 'analyze-screenplay',
                summary: '重连后正式状态已落盘',
                processedCount: 1,
                analysis: episodeAnalysis(1)
              })
            }
          };
          yield { type: 'turn.completed' };
        })()
      })
    })
  });

  const result = await runCodexAgentAction(
    { action: 'analyze-screenplay', projectRoot: root },
    {
      createCodex,
      ...analysisRuntime(),
      readAnalysisProgress: analysisProgressSequence(
        analysisProgress(),
        analysisProgress({ completed: [1] })
      ),
      emit: (line) => emitted.push(line),
      totalTimeoutMs: 1000,
      idleTimeoutMs: 500
    }
  );

  assert.equal(result.completed, true);
  assert.equal(result.processedCount, 1);
  assert.equal(emitted.includes('Codex Agent 连接短暂中断，正在自动重试（1/3）'), true);
});

test('non-fatal SDK error items do not abort a later valid analysis receipt', async (context) => {
  const root = await createProject(context);
  const emitted = [];
  const createCodex = async () => ({
    startThread: () => ({
      runStreamed: async () => ({
        events: (async function* () {
          yield { type: 'thread.started' };
          yield { type: 'turn.started' };
          yield {
            type: 'item.completed',
            item: { id: 'warning-1', type: 'error', message: `temporary read warning in ${root}` }
          };
          yield {
            type: 'item.completed',
            item: {
              type: 'agent_message',
              text: JSON.stringify({
                completed: true,
                action: 'analyze-screenplay',
                summary: '已恢复并完成本集分析',
                processedCount: 1,
                analysis: episodeAnalysis(1)
              })
            }
          };
          yield { type: 'turn.completed' };
        })()
      })
    })
  });

  const result = await runCodexAgentAction(
    { action: 'analyze-screenplay', projectRoot: root },
    {
      createCodex,
      ...analysisRuntime(),
      readAnalysisProgress: analysisProgressSequence(
        analysisProgress(),
        analysisProgress({ completed: [1] })
      ),
      emit: (line) => emitted.push(line),
      totalTimeoutMs: 1000,
      idleTimeoutMs: 500
    }
  );

  assert.equal(result.completed, true);
  assert.equal(result.processedCount, 1);
  assert.equal(emitted.some((line) => /Codex Agent 非致命提示/u.test(line)), true);
  assert.equal(emitted.some((line) => line.includes(root)), false);
});

test('network retry exhaustion aborts the SDK turn instead of waiting forever', async (context) => {
  const root = await createProject(context);
  const emitted = [];
  let sdkSignal = null;
  const createCodex = async () => ({
    startThread: () => ({
      runStreamed: async (_prompt, options) => {
        sdkSignal = options.signal;
        return {
          events: (async function* () {
            yield { type: 'turn.started' };
            for (let attempt = 1; attempt <= 3; attempt += 1) {
              yield { type: 'error', message: `temporary network error ${attempt}` };
            }
          })()
        };
      }
    })
  });

  await assert.rejects(
    runCodexAgentAction(
      { action: 'analyze-screenplay', projectRoot: root },
      {
        createCodex,
        ...analysisRuntime(),
        readAnalysisProgress: analysisProgressSequence(analysisProgress()),
        emit: (line) => emitted.push(line),
        totalTimeoutMs: 1000,
        idleTimeoutMs: 500,
        networkRetryLimit: 3
      }
    ),
    (error) => error instanceof CodexAgentWorkerError && error.code === 'CODEX_NETWORK_RETRY_EXHAUSTED'
  );
  assert.equal(sdkSignal?.aborted, true);
  assert.equal(emitted.includes('Codex Agent 连接短暂中断，正在自动重试（1/3）'), true);
  assert.equal(emitted.includes('Codex Agent 连接短暂中断，正在自动重试（2/3）'), true);
  assert.equal(emitted.includes('Codex Agent 连接短暂中断，正在自动重试（3/3）'), false);
});

test('authentication errors and repeated false completion receipts fail closed', async (context) => {
  const root = await createProject(context);
  const authCodex = async () => ({
    startThread: () => ({
      runStreamed: async () => ({ events: (async function* () { throw new Error('401 authentication required for token sk-abcdefghijk'); })() })
    })
  });
  await assert.rejects(
    runCodexAgentAction(
      { action: 'analyze-screenplay', projectRoot: root },
      {
        createCodex: authCodex,
        ...analysisRuntime(),
        readAnalysisProgress: analysisProgressSequence(analysisProgress()),
        emit: () => {},
        totalTimeoutMs: 1000,
        idleTimeoutMs: 500
      }
    ),
    (error) => error instanceof CodexAgentWorkerError && error.code === 'CODEX_AUTH_UNAVAILABLE'
  );

  let incompleteAttempts = 0;
  const incompleteCodex = async () => ({
    startThread: () => ({ runStreamed: async () => {
      incompleteAttempts += 1;
      return { events: standardEvents('analyze-screenplay', { completed: false }) };
    } })
  });
  await assert.rejects(
    runCodexAgentAction(
      { action: 'analyze-screenplay', projectRoot: root },
      {
        createCodex: incompleteCodex,
        ...analysisRuntime(),
        readAnalysisProgress: analysisProgressSequence(analysisProgress()),
        emit: () => {},
        totalTimeoutMs: 1000,
        idleTimeoutMs: 500
      }
    ),
    (error) => error instanceof CodexAgentWorkerError && error.code === 'INVALID_AGENT_RESULT'
  );
  assert.equal(incompleteAttempts, 2);
});

test('sanitizer removes project paths, credentials, usage and control characters', () => {
  const root = process.platform === 'win32' ? 'D:\\private\\project' : '/private/project';
  const sanitized = sanitizeAgentText(
    `${root} OPENAI_API_KEY=very-secret sk-abcdefghijk input_tokens=999\u0000`,
    root
  );
  for (const forbidden of [root, 'very-secret', 'abcdefghijk', '999', '\u0000']) {
    assert.equal(sanitized.includes(forbidden), false);
  }
});

test('generic SDK failures retain only sanitized diagnostic detail', () => {
  const error = classifyRuntimeError(new Error(
    'invalid_json_schema at D:\\private\\schema.json access_token=secret-value'
  ));
  assert.equal(error.code, 'CODEX_AGENT_FAILED');
  assert.match(error.message, /invalid_json_schema/u);
  assert.equal(error.message.includes('D:\\private'), false);
  assert.equal(error.message.includes('secret-value'), false);
});
