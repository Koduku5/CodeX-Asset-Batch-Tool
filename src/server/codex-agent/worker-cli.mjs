import { join } from 'node:path';

import {
  classifyProjectExecutionLease,
  readProjectExecutionLease
} from '../../../engine/scripts/lib/pipeline-runtime/execution-lease.mjs';
import { runWithProjectExecutionContext } from '../../../engine/scripts/lib/pipeline-runtime/execution-context.mjs';
import { resolveProjectScreenplayRoot } from '../project-storage/layout.mjs';
import {
  assetEnginePolicy,
  DEFAULT_ASSET_ENGINE_VERSION
} from './asset-engine-version.mjs';
import { workerError } from './worker-errors.mjs';
import { canonicalProject, exactWorkerInput } from './worker-runtime.mjs';

const CACHE_FIRST_PROMPT_ENVIRONMENT = 'KA_ASSET_CACHE_FIRST_PROMPT';
const ASSET_ENGINE_VERSION_ENVIRONMENT = 'KA_ASSET_ENGINE_VERSION';

const cacheFirstPromptFromEnvironment = (environment) => {
  const matches = Object.entries(environment ?? {})
    .filter(([key]) => key.toUpperCase() === CACHE_FIRST_PROMPT_ENVIRONMENT);
  if (matches.length === 0) return false;
  if (matches.length !== 1 || !['0', '1'].includes(matches[0][1])) {
    throw workerError(
      'INVALID_WORKER_INPUT',
      `${CACHE_FIRST_PROMPT_ENVIRONMENT} 只允许显式设为 0 或 1`
    );
  }
  return matches[0][1] === '1';
};

const assetEngineVersionFromEnvironment = (environment) => {
  const matches = Object.entries(environment ?? {})
    .filter(([key]) => key.toUpperCase() === ASSET_ENGINE_VERSION_ENVIRONMENT);
  if (matches.length === 0) return DEFAULT_ASSET_ENGINE_VERSION;
  if (matches.length !== 1) {
    throw workerError(
      'INVALID_WORKER_INPUT',
      `${ASSET_ENGINE_VERSION_ENVIRONMENT} 只允许出现一次`
    );
  }
  try {
    return assetEnginePolicy(matches[0][1]).version;
  } catch (error) {
    throw workerError(
      'INVALID_WORKER_INPUT',
      `${ASSET_ENGINE_VERSION_ENVIRONMENT} 只允许显式设为 v3、v4-shadow、v4、v5-shadow 或 v5`,
      error
    );
  }
};

const executionIdFromEnvironment = (environment) => {
  const matches = Object.entries(environment ?? {})
    .filter(([key]) => key.toUpperCase() === 'KA_PROJECT_EXECUTION_ID');
  if (matches.length !== 1) {
    throw workerError('PROJECT_EXECUTION_LOST', 'Agent worker 缺少唯一的项目执行上下文');
  }
  const executionId = matches[0][1];
  if (typeof executionId !== 'string' || !/^execution-[a-f0-9]{32}$/u.test(executionId)) {
    throw workerError('PROJECT_EXECUTION_INVALID', 'Agent worker 的项目执行上下文无效');
  }
  return executionId;
};

const WORKER_LEASE_AUTHORIZATION = Object.freeze({
  'analyze-screenplay': new Set([
    'analyze-screenplay:analysis',
    'run-full-pipeline:analysis',
    'build-scoped-workbook:analysis',
    'run-analysis-stage:analysis'
  ]),
  'build-world-overview': new Set([
    'build-world-overview:world-overview',
    'run-full-pipeline:world-overview',
    'build-scoped-workbook:world-overview',
    'run-world-overview-stage:world-overview'
  ]),
  'complete-asset-visual-specs': new Set([
    'complete-asset-visual-specs:asset-visual-specs',
    'run-full-pipeline:asset-visual-specs',
    'build-scoped-workbook:asset-visual-specs',
    'finalize-after-confirmation:asset-visual-specs',
    'run-asset-visual-specs-stage:asset-visual-specs'
  ]),
  'classify-prompt-branches': new Set(['classify-prompt-branches:excel'])
});

const workerActionAuthorizedByLease = (workerAction, lease) => (
  WORKER_LEASE_AUTHORIZATION[workerAction]?.has(`${lease?.action}:${lease?.phase}`) === true
);

export const runCodexAgentWorkerCli = async ({
  argv = process.argv,
  environment = process.env,
  signal = null,
  runAction,
  canonicalizeProject = canonicalProject,
  readExecutionLease = readProjectExecutionLease,
  classifyExecutionLease = classifyProjectExecutionLease
} = {}) => {
  if (typeof runAction !== 'function') throw new TypeError('runAction must be a function');
  if (!Array.isArray(argv) || ![8, 9].includes(argv.length)) {
    throw workerError('INVALID_WORKER_INPUT', 'Agent worker 只接受固定动作、项目根、软件级 Skill 注册表、软件脚本根和模型配置');
  }
  const request = exactWorkerInput({
    action: argv[2],
    projectRoot: argv[3],
    runtimeConfig: {
      model: argv[6] || null,
      reasoningEffort: argv[7] || null,
      analysisConcurrency: argv.length === 9 ? Number(argv[8]) : 3
    }
  });
  const executionId = executionIdFromEnvironment(environment);
  const projectRoot = await canonicalizeProject(request.projectRoot);
  const cacheRoot = readExecutionLease === readProjectExecutionLease
    ? await resolveProjectScreenplayRoot(projectRoot)
    : join(projectRoot, 'cache');
  let lease;
  try {
    lease = await readExecutionLease(cacheRoot);
  } catch (error) {
    throw workerError('PROJECT_EXECUTION_INVALID', 'Agent worker 无法校验项目执行租约', error);
  }
  if (!lease || lease.owner !== 'pipeline' || lease.executionId !== executionId) {
    throw workerError('PROJECT_EXECUTION_MISMATCH', 'Agent worker 与当前项目执行租约不匹配');
  }
  let classification;
  try {
    classification = await classifyExecutionLease(lease);
  } catch (error) {
    throw workerError('PROJECT_EXECUTION_INVALID', 'Agent worker 无法确认项目执行租约状态', error);
  }
  if (classification !== 'active') {
    throw workerError('PROJECT_EXECUTION_LOST', 'Agent worker 的项目执行租约已失效');
  }
  if (!workerActionAuthorizedByLease(request.action, lease)) {
    throw workerError('PROJECT_EXECUTION_ACTION_MISMATCH', 'Agent worker 动作未获当前项目执行租约授权');
  }
  const assetEngineVersion = assetEngineVersionFromEnvironment(environment);
  return runWithProjectExecutionContext({ executionId, owner: 'pipeline' }, () => runAction(
    { action: request.action, projectRoot, runtimeConfig: request.runtimeConfig },
    {
      signal,
      softwareSkillsRegistryPath: argv[4],
      softwareScriptsRoot: argv[5],
      cacheFirstPrompt: cacheFirstPromptFromEnvironment(environment),
      assetEngineVersion
    }
  ));
};
