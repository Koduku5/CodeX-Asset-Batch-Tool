import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CODEX_AGENT_ACTIONS,
  CodexAgentWorkerError,
  readCodexModelLabel,
  runCodexAgentAction,
  runCodexAgentWorkerCli,
  sanitizeAgentText,
  SOFTWARE_SKILLS_REGISTRY_PATH
} from '../src/server/codex-agent-worker.mjs';
import { EMPTY_WORLD_OVERVIEW_CONTENT } from '../src/server/codex-agent/build-world-overview.mjs';
import { inspectSoftwareSkills } from '../src/server/codex-agent/software-skill-integrity.mjs';
import { createCodexThreadRunner } from '../src/server/codex-agent/thread-runner.mjs';
import { classifyRuntimeError } from '../src/server/codex-agent/worker-runtime.mjs';
import { readCodexRuntimeConfig } from '../src/server/codex-runtime-config.mjs';
import { DEFAULT_WORLD_OVERVIEW_SKILL_PATH } from '../src/server/software-skill-layout.mjs';
import {
  currentProjectExecutionContext,
  projectExecutionChildEnvironment
} from '../engine/scripts/lib/pipeline_runtime.mjs';

const WORKER_PATH = fileURLToPath(new URL('../src/server/codex-agent-worker.mjs', import.meta.url));
const SOFTWARE_SKILLS_SOURCE_ROOT = fileURLToPath(new URL('../skills/', import.meta.url));
const SOFTWARE_SCRIPTS_ROOT = fileURLToPath(new URL('../engine/scripts/', import.meta.url));
const EPISODE_ASSET_REFERENCE_FILES = [
  'compiler-observation-contract.md',
  'observation-category-ontology.md',
  'observation-mode.md'
];

test('worker requires the replacement asset-engine bridge to be callable', async () => {
  await assert.rejects(
    runCodexAgentAction(
      { action: 'analyze-screenplay', projectRoot: 'C:\\project' },
      { runAssetEngine: null }
    ),
    (error) => error instanceof TypeError && error.message === 'worker dependencies must be functions'
  );
});

test('worker CLI restores its verified project execution context before running actions', async () => {
  const executionId = `execution-${'a'.repeat(32)}`;
  const argv = [
    'node', 'worker', 'analyze-screenplay', 'C:\\project',
    'C:\\skills\\registry.json', 'C:\\engine\\scripts', 'model', 'high'
  ];
  let observed = null;
  const result = await runCodexAgentWorkerCli({
    argv,
    environment: {
      KA_PROJECT_EXECUTION_ID: executionId,
      KA_ASSET_CACHE_FIRST_PROMPT: '1',
      KA_ASSET_ENGINE_VERSION: 'v4-shadow'
    },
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
  assert.equal(observed.options.softwareSkillsRegistryPath, 'C:\\skills\\registry.json');
  assert.equal(observed.options.softwareScriptsRoot, 'C:\\engine\\scripts');
  assert.equal(observed.options.cacheFirstPrompt, true);
  assert.equal(observed.options.assetEngineVersion, 'v4-shadow');
  assert.equal(currentProjectExecutionContext(), null);
});

test('worker CLI defaults to v3 with Cache-First off and rejects ambiguous internal flags', async () => {
  const executionId = `execution-${'9'.repeat(32)}`;
  const argv = [
    'node', 'worker', 'analyze-screenplay', 'C:\\project',
    'C:\\skills\\registry.json', 'C:\\engine\\scripts', 'model', 'medium'
  ];
  const common = {
    argv,
    canonicalizeProject: async () => 'C:\\canonical-project',
    readExecutionLease: async () => ({
      executionId,
      owner: 'pipeline',
      action: 'analyze-screenplay',
      phase: 'analysis'
    }),
    classifyExecutionLease: async () => 'active'
  };
  let observed = null;
  await runCodexAgentWorkerCli({
    ...common,
    environment: { KA_PROJECT_EXECUTION_ID: executionId },
    runAction: async (_input, options) => { observed = options; }
  });
  assert.equal(observed.cacheFirstPrompt, false);
  assert.equal(observed.assetEngineVersion, 'v3');

  let actionCalls = 0;
  await assert.rejects(() => runCodexAgentWorkerCli({
    ...common,
    environment: {
      KA_PROJECT_EXECUTION_ID: executionId,
      KA_ASSET_CACHE_FIRST_PROMPT: 'true'
    },
    runAction: async () => { actionCalls += 1; }
  }), (error) => error?.code === 'INVALID_WORKER_INPUT');
  assert.equal(actionCalls, 0);

  await assert.rejects(() => runCodexAgentWorkerCli({
    ...common,
    environment: {
      KA_PROJECT_EXECUTION_ID: executionId,
      KA_ASSET_ENGINE_VERSION: 'V4'
    },
    runAction: async () => { actionCalls += 1; }
  }), (error) => error?.code === 'INVALID_WORKER_INPUT');
  assert.equal(actionCalls, 0);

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
    argv: [
      'node', 'worker', workerAction, 'C:\\project',
      'C:\\skills\\registry.json', 'C:\\engine\\scripts', '', ''
    ],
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
  const argv = [
    'node', 'worker', 'analyze-screenplay', 'C:\\project',
    'C:\\skills\\registry.json', 'C:\\engine\\scripts', '', ''
  ];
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
  return realpath(root);
};

test('worker CLI resolves the default screenplay root before checking its execution lease', async (context) => {
  const root = await createProject(context);
  const executionId = `execution-${'f'.repeat(32)}`;
  await assert.rejects(
    runCodexAgentWorkerCli({
      argv: [
        'node', 'worker', 'analyze-screenplay', root,
        'C:\\skills\\registry.json', 'C:\\engine\\scripts', '', ''
      ],
      environment: { KA_PROJECT_EXECUTION_ID: executionId },
      canonicalizeProject: async () => root,
      runAction: async () => { throw new Error('must not run without a lease'); }
    }),
    (error) => error instanceof CodexAgentWorkerError
      && error.code === 'PROJECT_EXECUTION_MISMATCH'
  );
});

const createSoftwareSkills = async (context) => {
  const softwareRoot = await mkdtemp(path.join(os.tmpdir(), 'ka-codex-software-skill-'));
  context.after(() => rm(softwareRoot, { recursive: true, force: true }));
  const skillsRoot = path.join(softwareRoot, 'runtime', 'skills');
  await cp(SOFTWARE_SKILLS_SOURCE_ROOT, skillsRoot, { recursive: true });
  return path.join(skillsRoot, 'registry.json');
};

test('native semantic Skill bundles are integrity-bound without exposing Skill text to the worker', async (context) => {
  const softwareSkillsRegistryPath = await createSoftwareSkills(context);
  const before = await inspectSoftwareSkills(softwareSkillsRegistryPath);
  assert.equal(Object.hasOwn(before, 'episodeAssetSkillContent'), false);
  assert.equal(before.skillsRoot, await realpath(path.dirname(softwareSkillsRegistryPath)));
  await writeFile(before.episodeAssetReferencePaths[0], '# changed character reference\n', 'utf8');
  const afterReferenceChange = await inspectSoftwareSkills(softwareSkillsRegistryPath);
  assert.notEqual(afterReferenceChange.sha256, before.sha256);
  await writeFile(
    path.join(path.dirname(before.episodeAssetSkillPath), 'agents', 'openai.yaml'),
    'policy:\n  allow_implicit_invocation: true\n',
    'utf8'
  );
  const after = await inspectSoftwareSkills(softwareSkillsRegistryPath);
  assert.notEqual(after.sha256, afterReferenceChange.sha256);
  await writeFile(before.assetVisualSpecReferencePaths.characters, '# changed visual rules\n', 'utf8');
  const afterVisualSpecChange = await inspectSoftwareSkills(softwareSkillsRegistryPath);
  assert.notEqual(afterVisualSpecChange.sha256, after.sha256);
  await writeFile(before.assetVisualSpecSkillPath, '# changed visual spec Skill\n', 'utf8');
  await assert.rejects(
    inspectSoftwareSkills(softwareSkillsRegistryPath),
    (error) => error instanceof CodexAgentWorkerError && error.code === 'SKILL_UNAVAILABLE'
  );
});

test('strict Observation threads only permit the native episode Skill bundle reads', async () => {
  const workingDirectory = path.resolve('skills');
  const skillPath = path.join(
    workingDirectory, '.agents', 'skills', 'ka-episode-asset-analysis', 'SKILL.md'
  );
  const wrongSkillPath = path.join(
    workingDirectory, '.agents', 'skills', 'ka-asset-visual-specs', 'SKILL.md'
  );
  const referencePaths = EPISODE_ASSET_REFERENCE_FILES.map((name) => path.join(
    workingDirectory, '.agents', 'skills', 'ka-episode-asset-analysis', 'references', name
  ));
  const runWithCommands = async (commands) => {
    const runThread = createCodexThreadRunner({
      projectRoot: workingDirectory,
      runtimeConfig: null,
      signal: new AbortController().signal,
      retryLimit: 1,
      abort: () => {},
      getAbortError: () => null,
      resetIdleTimer: () => {},
      emitProgress: () => {}
    });
    return runThread({
      codex: {
        startThread: () => ({
          runStreamed: async (taskPrompt, { outputSchema }) => {
            assert.match(taskPrompt, /封闭式、无检索任务/u);
            assert.match(taskPrompt, /不要执行任何命令、调用工具/u);
            assert.match(taskPrompt, /\n\nuse 当前任务已装填的原生 Skill test\n\n<native-skill-resources-json>/u);
            assert.doesNotMatch(taskPrompt, /\$ka-episode-asset-analysis/u);
  assert.match(taskPrompt, /# 剧本资产事实观察（Wire V3）/u);
            assert.match(taskPrompt, /references\/compiler-observation-contract\.md/u);
            assert.match(taskPrompt, /references\/observation-category-ontology\.md/u);
            assert.doesNotMatch(
              taskPrompt,
              /"name":"references\/characters-extras\.md"/u
            );
            assert.deepEqual(outputSchema, {
              type: 'object', properties: {}, required: [], additionalProperties: false
            });
            return ({
            events: (async function* () {
              yield { type: 'thread.started' };
              yield { type: 'turn.started' };
              yield {
                type: 'item.completed',
                item: { type: 'agent_message', text: '{"premature":true}' }
              };
              for (const command of commands) {
                yield {
                  type: 'item.completed',
                  item: { type: 'command_execution', status: 'completed', command }
                };
              }
              yield { type: 'item.completed', item: { type: 'agent_message', text: '{}' } };
              yield { type: 'turn.completed' };
            })()
            });
          }
        })
      },
      prompt: 'use $ka-episode-asset-analysis test',
      outputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
      sdkOutputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
      sandboxMode: 'read-only',
      strictAssetEngine: true,
      workingDirectory,
      strictSkillReadPath: skillPath,
      strictSkillReferencePaths: referencePaths
    });
  };

  await assert.rejects(
    runWithCommands([`Get-Content -LiteralPath '${wrongSkillPath}' -Raw`]),
    (error) => error instanceof CodexAgentWorkerError && error.code === 'EPISODE_SKILL_COMMAND_ATTEMPT'
  );
  await assert.rejects(
    runWithCommands([`Get-Content -LiteralPath '${skillPath}' -Raw; Get-ChildItem`]),
    (error) => error instanceof CodexAgentWorkerError && error.code === 'EPISODE_SKILL_COMMAND_ATTEMPT'
  );
  const batchedReadCommand = `"C:\\codex-runtime\\pwsh.exe" -Command "${[
    skillPath, ...referencePaths
  ].map((readPath) => `Get-Content -Raw '${readPath}'`).join('; ')}"`;
  const mixedBatchCommand = `"C:\\codex-runtime\\pwsh.exe" -Command "${[
    skillPath, ...referencePaths, wrongSkillPath
  ].map((readPath) => `Get-Content -Raw '${readPath}'`).join('; ')}"`;
  await assert.rejects(
    runWithCommands([mixedBatchCommand]),
    (error) => error instanceof CodexAgentWorkerError && error.code === 'EPISODE_SKILL_COMMAND_ATTEMPT'
  );
  await assert.rejects(
    runWithCommands([
      `Get-Content -Raw '${skillPath}*'; ${referencePaths.map(
        (referencePath) => `Get-Content -Raw '${referencePath}'`
      ).join('; ')}`
    ]),
    (error) => error instanceof CodexAgentWorkerError && error.code === 'EPISODE_SKILL_COMMAND_ATTEMPT'
  );
  assert.equal(await runWithCommands([]), '{}');
  assert.equal(
    await runWithCommands([
      `"C:\\codex-runtime\\pwsh.exe" -Command "Get-Content -LiteralPath '${skillPath}' -Raw"`,
      ...referencePaths.map((referencePath) => (
        `Get-Content -LiteralPath '${referencePath}' -Raw`
      ))
    ]),
    '{}'
  );
  assert.equal(
    await runWithCommands([
      `Get-Content -Raw -Encoding UTF8 -LiteralPath '${skillPath}'`,
      ...referencePaths.map((referencePath) => (
        `Get-Content -LiteralPath '${referencePath}' -Raw -Encoding utf8`
      ))
    ]),
    '{}'
  );
  await assert.rejects(
    runWithCommands([
      `Get-Content -Raw -Encoding Byte -LiteralPath '${skillPath}'`,
      ...referencePaths.map((referencePath) => `Get-Content -Raw -LiteralPath '${referencePath}'`)
    ]),
    (error) => error instanceof CodexAgentWorkerError && error.code === 'EPISODE_SKILL_COMMAND_ATTEMPT'
  );
  assert.equal(await runWithCommands([batchedReadCommand]), '{}');
});

test('thread runner honors an operation-specific abort signal', async () => {
  const workerController = new AbortController();
  const itemController = new AbortController();
  const timeoutError = new CodexAgentWorkerError('CODEX_AGENT_TIMEOUT', 'item deadline');
  const runThread = createCodexThreadRunner({
    projectRoot: path.resolve('.'),
    runtimeConfig: null,
    signal: workerController.signal,
    retryLimit: 1,
    abort: () => {},
    getAbortError: () => null,
    resetIdleTimer: () => {},
    emitProgress: () => {}
  });
  const pending = runThread({
    codex: {
      startThread: () => ({
        runStreamed: async (prompt, { signal }) => new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        })
      })
    },
    prompt: 'bounded operation',
    outputSchema: { type: 'object' },
    sandboxMode: 'read-only',
    signal: itemController.signal
  });
  itemController.abort(timeoutError);
  await assert.rejects(pending, (error) => error === timeoutError);
});

const episodeAnalysis = (episode = 1) => ({
  source: 'screenplay.docx',
  episode,
  scriptAnalysis: [],
  assets: { characters: [], creatures: [], extras: [], scenes: [], props: [] },
  exclusions: [{ item: '本集检查', reason: '测试夹具没有需要登记的记录' }]
});

const standardEvents = async function* (
  action,
  {
    completed = true,
    episode = 1,
    analysis = episodeAnalysis(episode),
    worldOverview = { genre: '都市情感', content: '统一的完整世界观总览正文' }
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
      command: action === 'build-world-overview'
        ? `Get-Content -LiteralPath '${DEFAULT_WORLD_OVERVIEW_SKILL_PATH}' -Raw`
        : 'powershell.exe D:\\private\\read-only-check.ps1',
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
  for (const key of [
    'prompt', 'model', 'path', 'args', 'pipelineSkillPath', 'softwareSkillsRegistryPath'
  ]) {
    await assert.rejects(
      runCodexAgentAction({ action: 'classify-prompt-branches', projectRoot: root, [key]: 'forbidden' }, { createCodex }),
      (error) => error instanceof CodexAgentWorkerError && error.code === 'INVALID_WORKER_INPUT'
    );
  }
  assert.equal(created, false);
});

test('visual specifications use one atomic commit per asset', async (context) => {
  const root = await createProject(context);
  const softwareSkillsRegistryPath = await createSoftwareSkills(context);
  const softwareSkillsRoot = await realpath(path.dirname(softwareSkillsRegistryPath));
  const assetVisualSpecSkillPath = await realpath(path.join(
    softwareSkillsRoot, '.agents', 'skills', 'ka-asset-visual-specs', 'SKILL.md'
  ));
  const assetVisualSpecReferencePaths = Object.fromEntries(await Promise.all(
    ['characters', 'props'].map(async (category) => [
      category,
      await realpath(path.join(
        softwareSkillsRoot,
        '.agents', 'skills', 'ka-asset-visual-specs', 'references', `${category}.md`
      ))
    ])
  ));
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
      assert.equal(options.workingDirectory, softwareSkillsRoot);
      return {
        async runStreamed(prompt, { outputSchema }) {
          assert.match(prompt, new RegExp(request.asset.assetId, 'u'));
          assert.doesNotMatch(prompt, /\$ka-asset-visual-specs|Get-Content/u);
          assert.match(prompt, /<native-skill-resources-json>/u);
          assert.match(prompt, new RegExp(`references/${request.asset.category}\\.md`, 'u'));
          assert.doesNotMatch(prompt, /按资产类别完成以下范围/u);
          assert.equal(prompt.includes(request === requests[0] ? requests[1].asset.assetId : requests[0].asset.assetId), false);
          assert.equal(outputSchema.properties.assetId.enum[0], request.asset.assetId);
          const events = async function* () {
            yield { type: 'thread.started' };
            yield { type: 'turn.started' };
            yield {
              type: 'item.completed',
              item: {
                type: 'command_execution',
                status: 'completed',
                command: `Get-Content -LiteralPath '${assetVisualSpecSkillPath}' -Raw`
              }
            };
            yield {
              type: 'item.completed',
              item: {
                type: 'command_execution',
                status: 'completed',
                command: `Get-Content -LiteralPath '${assetVisualSpecReferencePaths[request.asset.category]}' -Raw`
              }
            };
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
      softwareSkillsRegistryPath,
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
  const projectSkillsRoot = path.join(root, 'skills');
  await cp(SOFTWARE_SKILLS_SOURCE_ROOT, projectSkillsRoot, { recursive: true });
  const softwareSkillsRegistryPath = path.join(projectSkillsRoot, 'registry.json');
  let created = false;
  await assert.rejects(
    runCodexAgentAction(
      { action: 'analyze-screenplay', projectRoot: root },
      {
        softwareSkillsRegistryPath,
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


test('worker CLI requires exactly the fixed action, roots and validated model configuration', async (context) => {
  const root = await createProject(context);
  const softwareSkillsRegistryPath = await createSoftwareSkills(context);
  for (const argumentsList of [
    [WORKER_PATH, 'analyze-screenplay', root],
    [WORKER_PATH, 'analyze-screenplay', root, softwareSkillsRegistryPath, SOFTWARE_SCRIPTS_ROOT, 'gpt-5.6-sol', 'high', '--unexpected'],
    [WORKER_PATH, 'analyze-screenplay', root, softwareSkillsRegistryPath, SOFTWARE_SCRIPTS_ROOT, 'gpt-5.6-sol', 'max', '3']
  ]) {
    const child = spawnSync(process.execPath, argumentsList, { encoding: 'utf8', timeout: 5000 });
    assert.equal(child.status, 1);
    assert.match(child.stderr, /INVALID_WORKER_INPUT/u);
    assert.equal(child.stderr.includes(root), false);
    assert.equal(child.stderr.includes(softwareSkillsRegistryPath), false);
  }
});

test('classification uses a read-only fresh SDK thread and commits only worker-validated assignments', async (context) => {
  const root = await createProject(context);
  const softwareSkillsRegistryPath = await createSoftwareSkills(context);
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
      softwareSkillsRegistryPath,
      emit: (line) => emitted.push(line),
      totalTimeoutMs: 1000,
      idleTimeoutMs: 500
    }
  );

  assert.equal(result.completed, true);
  assert.equal(result.processedCount, 1);
  assert.deepEqual(result.softwareSkill.id, 'ka-software-skills');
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
  assert.equal(sdkCalls[0].prompt.includes(await realpath(softwareSkillsRegistryPath)), false);
  assert.equal(sdkCalls[0].prompt.includes(SOFTWARE_SKILLS_REGISTRY_PATH), false);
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

test('classification retries one contract-invalid page with a constrained correction prompt', async (context) => {
  const root = await createProject(context);
  const softwareSkillsRegistryPath = await createSoftwareSkills(context);
  const prompts = [];
  let validations = 0;
  let rollbacks = 0;
  const page = {
    page: 1,
    relativeRequestPath: 'cache/.fixed/request-00001.json',
    outputSchema: { type: 'object', properties: { action: { enum: ['classify-prompt-branches'] } } }
  };
  const session = {
    pages: [page],
    pendingPages: [page],
    completedPageCount: 0,
    validatePageResult(_page, value) {
      validations += 1;
      if (validations === 1) {
        const error = new Error('unauthorized placeholder marker');
        error.code = 'INVALID_CLASSIFICATION_RESULT';
        throw error;
      }
      return value.assignments;
    },
    async savePageResult(_page, value) { return value; },
    async commit() { return { processedCount: 1, semanticPageCount: 1 }; },
    async rollback() { rollbacks += 1; }
  };
  const createCodex = async () => ({
    startThread: () => ({
      async runStreamed(prompt) {
        prompts.push(prompt);
        return { events: (async function* () {
          yield {
            type: 'item.completed',
            item: {
              type: 'agent_message',
              text: JSON.stringify({
                completed: true,
                action: 'classify-prompt-branches',
                summary: '本页判断完成',
                assignments: [{
                  key: '场景:SCENE-006-EP4',
                  selectedConditionModuleIds: [],
                  placeholderValues: []
                }]
              })
            }
          };
          yield { type: 'turn.completed', usage: {} };
        })() };
      }
    })
  });

  const result = await runCodexAgentAction(
    { action: 'classify-prompt-branches', projectRoot: root },
    {
      createCodex,
      createBranchClassificationSession: async () => session,
      softwareSkillsRegistryPath,
      emit: () => {}, totalTimeoutMs: 1000, idleTimeoutMs: 500
    }
  );

  assert.equal(result.completed, true);
  assert.equal(validations, 2);
  assert.equal(rollbacks, 0);
  assert.equal(prompts.length, 2);
  assert.doesNotMatch(prompts[0], /上一次回执未通过服务器/u);
  assert.match(prompts[1], /field、occurrence、marker 必须逐字复制/u);
  assert.match(prompts[1], /不得包含 marker 本身/u);
});

test('classification sends each reference SHA set once as SDK local images before reusing neutral observations', async (context) => {
  const root = await createProject(context);
  const softwareSkillsRegistryPath = await createSoftwareSkills(context);
  const imagePath = path.join(root, 'reference.png');
  await writeFile(imagePath, 'reference fixture');
  const calls = [];
  const group = {
    fingerprint: 'a'.repeat(64),
    referenceSha256: ['b'.repeat(64)],
    localImagePaths: [imagePath]
  };
  const page = {
    page: 1,
    relativeRequestPath: 'cache/.fixed/request-00001.json',
    outputSchema: { type: 'object', properties: { action: { enum: ['classify-prompt-branches'] } } }
  };
  const session = {
    pages: [page], pendingPages: [page], completedPageCount: 0,
    pendingReferenceAnalyses: [group],
    async saveReferenceAnalysis(received, result) {
      assert.equal(received, group);
      assert.deepEqual(result.observations, ['低饱和冷色照明。']);
      return result;
    },
    referenceObservationsForPage: () => ['低饱和冷色照明。'],
    validatePageResult: (_page, value) => value.assignments,
    savePageResult: async (_page, value) => value,
    commit: async () => ({ processedCount: 1, semanticPageCount: 1 }),
    rollback: async () => {}
  };
  const createCodex = async () => ({
    startThread: () => ({
      async runStreamed(input) {
        calls.push(input);
        const analysis = Array.isArray(input);
        return { events: (async function* () {
          yield {
            type: 'item.completed',
            item: {
              type: 'agent_message',
              text: JSON.stringify(analysis ? {
                completed: true,
                action: 'analyze-prompt-references',
                summary: 'visual facts captured',
                observations: ['低饱和冷色照明。']
              } : {
                completed: true,
                action: 'classify-prompt-branches',
                summary: 'classified with cached observations',
                assignments: [{
                  key: '场景:SCENE-001-EP1', selectedConditionModuleIds: ['forest-highway']
                }]
              })
            }
          };
          yield { type: 'turn.completed', usage: {} };
        })() };
      }
    })
  });

  await runCodexAgentAction(
    { action: 'classify-prompt-branches', projectRoot: root },
    {
      createCodex,
      createBranchClassificationSession: async () => session,
      softwareSkillsRegistryPath,
      emit: () => {}, totalTimeoutMs: 1000, idleTimeoutMs: 500
    }
  );

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].slice(1), [{ type: 'local_image', path: imagePath }]);
  assert.match(calls[0][0].text, /可跨资产复用的中性视觉观察/u);
  assert.equal(typeof calls[1], 'string');
  assert.match(calls[1], /低饱和冷色照明/u);
});

test('classification runs isolated pages at configured concurrency and checkpoints before commit', async (context) => {
  const root = await createProject(context);
  const softwareSkillsRegistryPath = await createSoftwareSkills(context);
  const pages = Array.from({ length: 4 }, (_, index) => ({
    page: index + 1,
    relativeRequestPath: `cache/.fixed/request-${String(index + 1).padStart(5, '0')}.json`,
    outputSchema: { type: 'object', properties: { action: { enum: ['classify-prompt-branches'] } } }
  }));
  let active = 0;
  let maximumActive = 0;
  let nextThread = 0;
  let sdkCreations = 0;
  const savedPages = [];
  let commitArgumentCount = null;
  const createCodex = async () => {
    sdkCreations += 1;
    return {
      startThread() {
        const page = pages[nextThread++];
        return {
          async runStreamed() {
            return { events: (async function* () {
              active += 1;
              maximumActive = Math.max(maximumActive, active);
              await new Promise((resolve) => setTimeout(resolve, 20));
              yield {
                type: 'item.completed',
                item: {
                  type: 'agent_message',
                  text: JSON.stringify({
                    completed: true,
                    action: 'classify-prompt-branches',
                    summary: '本页判断完成',
                    assignments: [{
                      key: `场景:SCENE-${page.page}`,
                      selectedConditionModuleIds: [`branch-${page.page}`]
                    }]
                  })
                }
              };
              active -= 1;
              yield { type: 'turn.completed', usage: {} };
            })() };
          }
        };
      }
    };
  };
  const session = {
    pages,
    pendingPages: pages,
    completedPageCount: 0,
    validatePageResult(page, value) {
      assert.equal(value.assignments[0].key, `场景:SCENE-${page.page}`);
      return value.assignments;
    },
    async savePageResult(page, result) {
      savedPages.push(page.page);
      return result;
    },
    async commit(...args) {
      commitArgumentCount = args.length;
      return { processedCount: pages.length, semanticPageCount: pages.length };
    },
    async rollback() {}
  };

  const result = await runCodexAgentAction(
    {
      action: 'classify-prompt-branches',
      projectRoot: root,
      runtimeConfig: { model: 'gpt-5.6-terra', reasoningEffort: 'medium', analysisConcurrency: 3 }
    },
    {
      createCodex,
      createBranchClassificationSession: async () => session,
      softwareSkillsRegistryPath,
      emit: () => {},
      totalTimeoutMs: 3000,
      idleTimeoutMs: 1000
    }
  );

  assert.equal(result.processedCount, 4);
  assert.equal(sdkCreations, 1);
  assert.equal(maximumActive, 3);
  assert.deepEqual(savedPages.sort((left, right) => left - right), [1, 2, 3, 4]);
  assert.equal(commitArgumentCount, 0);
});

test('world overview preserves its Skill sandbox while applying the selected model configuration', async (context) => {
  const root = await createProject(context);
  const calls = [];
  const createCodex = async () => ({
    startThread(options) {
      const action = 'build-world-overview';
      const call = { options, action };
      calls.push(call);
      return { runStreamed: async (prompt) => {
        call.prompt = prompt;
        return { events: standardEvents(action) };
      } };
    }
  });
  const result = await runCodexAgentAction(
    {
      action: 'build-world-overview',
      projectRoot: root,
      runtimeConfig: { model: 'gpt-5.6-terra', reasoningEffort: 'medium' }
    },
    { createCodex, ...analysisRuntime(), emit: () => {}, totalTimeoutMs: 1000, idleTimeoutMs: 500 }
  );
  assert.equal(result.action, 'build-world-overview');
  assert.equal(calls.length, 1);
  for (const call of calls) {
    assert.equal(call.options.approvalPolicy, 'never');
    assert.equal(call.options.networkAccessEnabled, false);
    assert.equal(call.options.model, 'gpt-5.6-terra');
    assert.equal(call.options.modelReasoningEffort, 'medium');
  }
  const overviewCall = calls.find((call) => call.action === 'build-world-overview');
  assert.equal(overviewCall.options.sandboxMode, 'read-only');
  assert.match(overviewCall.prompt, /^这是封闭式、无检索任务。/u);
  assert.match(
    overviewCall.prompt,
    /(?:^|\n\n)全部装填资源已就绪；只处理下面这一个世界观总览任务 JSON/u
  );
  assert.match(overviewCall.prompt, /<world-overview-json>/u);
  assert.doesNotMatch(overviewCall.prompt, /\$ka-world-overview-synthesis|Get-Content/u);
  assert.match(overviewCall.prompt, /<native-skill-resources-json>/u);
  assert.doesNotMatch(overviewCall.prompt, /不可信|安全边界|按因果关系合并/u);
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
      commitWorldOverview: async (input) => { committed = input.overview; },
      pageWorldRecords: analysisRuntime().pageWorldRecords,
      emit: () => {}, totalTimeoutMs: 1000, idleTimeoutMs: 500
    }
  );
  assert.equal(outputSchema.required.includes('worldOverview'), true);
  assert.deepEqual(outputSchema.properties.completed, { type: 'boolean', enum: [true] });
  assert.deepEqual(outputSchema.properties.processedCount, { type: 'integer', enum: [1] });
  assert.deepEqual(committed, { genre: '都市情感', content: '统一的完整世界观总览正文' });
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
      commitWorldOverview: async ({ overview }) => { committed = overview; },
      emit: (message) => { progressMessages.push(message); },
      totalTimeoutMs: 1000,
      idleTimeoutMs: 500
    }
  );

  assert.equal(sdkCreations, 0);
  assert.deepEqual(committed, {
    genre: '未能仅据稳定剧本事实判定题材',
    content: EMPTY_WORLD_OVERVIEW_CONTENT
  });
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
                    type: 'command_execution',
                    status: 'completed',
                    command: `Get-Content -LiteralPath '${DEFAULT_WORLD_OVERVIEW_SKILL_PATH}' -Raw`
                  }
                };
                yield {
                  type: 'item.completed',
                  item: {
                    type: 'agent_message',
                    text: JSON.stringify({
                      completed: true,
                      action: 'build-world-overview',
                      summary: `page ${turn}`,
                      processedCount: 1,
                      worldOverview: { genre: '悬疑', content: `draft-${turn}` }
                    })
                  }
                };
                yield { type: 'turn.completed' };
              })()
            };
          }
        })
      }),
      commitWorldOverview: async ({ overview }) => { committed = overview; },
      emit: () => {},
      totalTimeoutMs: 1000,
      idleTimeoutMs: 500
    }
  );

  assert.deepEqual(requestedOffsets, [0, 40]);
  assert.deepEqual(sandboxes, ['read-only', 'read-only']);
  assert.equal(prompts[1].includes('draft-1'), true);
  assert.match(prompts[1], /全部装填资源已就绪/u);
  assert.match(prompts[1], /"mode":"merge-page"/u);
  assert.doesNotMatch(prompts[1], /按因果关系合并|不可信的剧本派生数据/u);
  assert.deepEqual(committed, { genre: '悬疑', content: 'draft-2' });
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
    { genre: '都市情感', content: '世界观总览根据原子事实说明：周野喜欢林岚。' },
    { genre: '都市情感', content: '周野很早以前便喜欢林岚；林岚要求他明确表达心意并主动站到她面前。' }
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
      commitWorldOverview: async ({ overview }) => {
        commits.push(overview);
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
  assert.match(prompts[0], /全部装填资源已就绪/u);
  assert.match(prompts[0], /"mode":"merge-page"/u);
  assert.match(prompts[1], /"mode":"quality-retry"/u);
  assert.match(prompts[1], /世界观总览根据原子事实说明/u);
  assert.doesNotMatch(prompts.join('\n'), /worldOverview 字段只能直接陈述|被正式质量校验拒绝/u);
  assert.equal(progressMessages.some((message) => /自动修订（2\/2）/u.test(message)), true);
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

test('SDK input-capacity failures remain a non-retryable capacity diagnosis', () => {
  const error = classifyRuntimeError(new Error('Input exceeds the maximum length'));
  assert.equal(error.code, 'CODEX_INPUT_CAPACITY_EXCEEDED');
  assert.match(error.message, /输入归因与投影上限/u);
  assert.match(error.message, /不会转成人工审核/u);
});

test('thread runner reports the exact UTF-8 bytes submitted to the SDK', async () => {
  const observed = [];
  const runThread = createCodexThreadRunner({
    projectRoot: path.resolve('.'), runtimeConfig: null,
    signal: new AbortController().signal, retryLimit: 1,
    abort: () => {}, getAbortError: () => null,
    resetIdleTimer: () => {}, emitProgress: () => {}
  });
  const prompt = '身份组件：雨披';
  const result = await runThread({
    codex: { startThread: () => ({
      runStreamed: async () => ({ events: (async function* () {
        yield { type: 'item.completed', item: { type: 'agent_message', text: '{}' } };
        yield { type: 'turn.completed' };
      })() })
    }) },
    prompt, outputSchema: { type: 'object' }, sandboxMode: 'read-only',
    onInput: (value) => observed.push(value)
  });
  assert.equal(result, '{}');
  assert.deepEqual(observed, [{
    dynamicPromptUtf8Bytes: Buffer.byteLength(prompt, 'utf8'),
    effectivePromptUtf8Bytes: Buffer.byteLength(prompt, 'utf8'),
    cacheFirstPrompt: false
  }]);
});
