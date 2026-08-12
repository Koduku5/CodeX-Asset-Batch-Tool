import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  classifyProjectExecutionLease,
  readProjectExecutionLease,
  runWithProjectExecutionContext
} from '../../engine/scripts/lib/pipeline_runtime.mjs';

import { createPromptBranchClassificationSession } from './prompt-branch-classification.mjs';
import { readCodexModelLabel } from './codex-runtime-config.mjs';
import {
  nextAnalysisEpisode,
  normalizeAnalysisProgress,
  readAnalysisProgressFile,
  verifyEpisodeCommit
} from './codex-agent/analysis-progress.mjs';
import { runBranchClassificationAction } from './codex-agent/branch-classification-action.mjs';
import {
  commitWorldOverviewWithQualityRetry,
  EMPTY_WORLD_OVERVIEW_CONTENT,
  validateWorldOverviewPage,
  worldOverviewPagePrompt
} from './codex-agent/build-world-overview.mjs';
import { visualSpecPrompt } from './codex-agent/complete-asset-visual-specs.mjs';
import { resultSchema, visualSpecResultSchema } from './codex-agent/contracts.mjs';
import { isOutside } from './codex-agent/path-safety.mjs';
import {
  commitAnalysisEpisodeDefault,
  commitWorldOverviewDefault,
  pageWorldRecordsDefault,
  prepareAnalysisEpisodeDefault,
  runVisualSpecScriptDefault
} from './codex-agent/pipeline-bridge.mjs';
import {
  parseAgentJson,
  parseFinalResult,
  reconcileAnalysisAssetIdentities,
  validateSchemaValue
} from './codex-agent/result-validation.mjs';
import {
  publicSkillReceipt,
  SOFTWARE_EPISODE_ASSET_SKILL_PATH,
  SOFTWARE_PIPELINE_SKILL_PATH,
  inspectSoftwarePipelineSkill,
  verifySoftwarePipelineSkill
} from './codex-agent/software-skill-integrity.mjs';
import { createCodexThreadRunner } from './codex-agent/thread-runner.mjs';
import {
  CodexAgentWorkerError,
  sanitizeAgentText,
  workerError
} from './codex-agent/worker-errors.mjs';
import {
  CODEX_AGENT_ACTIONS,
  DEFAULT_TIMEOUTS,
  MAX_PROGRESS_EVENTS,
  boundedRetryLimit,
  boundedTimeout,
  canonicalProject,
  classifyRuntimeError,
  exactWorkerInput,
  analysisReceiptRetryProgress,
  loadDefaultCodex,
  promptForAnalysisEpisode,
  promptForAnalysisRetry
} from './codex-agent/worker-runtime.mjs';
import { resolveProjectScreenplayRoot } from './project-storage/layout.mjs';

export { CODEX_AGENT_ACTIONS, CodexAgentWorkerError, SOFTWARE_EPISODE_ASSET_SKILL_PATH, SOFTWARE_PIPELINE_SKILL_PATH, readCodexModelLabel, reconcileAnalysisAssetIdentities, sanitizeAgentText };

export async function runCodexAgentAction(input, {
  createCodex = loadDefaultCodex,
  createBranchClassificationSession = createPromptBranchClassificationSession,
  readAnalysisProgress = readAnalysisProgressFile,
  prepareAnalysisEpisode = prepareAnalysisEpisodeDefault,
  commitAnalysisEpisode = commitAnalysisEpisodeDefault,
  commitWorldOverview = commitWorldOverviewDefault,
  pageWorldRecords = pageWorldRecordsDefault,
  runVisualSpecScript = runVisualSpecScriptDefault,
  resolveModelLabel = readCodexModelLabel,
  emit = (line) => process.stdout.write(`${line}\n`),
  pipelineSkillPath = SOFTWARE_PIPELINE_SKILL_PATH,
  signal = null,
  totalTimeoutMs,
  idleTimeoutMs,
  networkRetryLimit
} = {}) {
  if (typeof createCodex !== 'function' || typeof createBranchClassificationSession !== 'function'
    || typeof readAnalysisProgress !== 'function' || typeof resolveModelLabel !== 'function'
    || typeof prepareAnalysisEpisode !== 'function' || typeof commitAnalysisEpisode !== 'function'
    || typeof commitWorldOverview !== 'function'
    || typeof pageWorldRecords !== 'function'
    || typeof runVisualSpecScript !== 'function'
    || typeof emit !== 'function') {
    throw new TypeError('worker dependencies must be functions');
  }
  const request = exactWorkerInput(input);
  const projectRoot = await canonicalProject(request.projectRoot);
  const pipelineSkill = await inspectSoftwarePipelineSkill(pipelineSkillPath);
  if (!isOutside(projectRoot, pipelineSkill.path)
    || !isOutside(pipelineSkill.root, projectRoot)
    || !isOutside(projectRoot, pipelineSkill.episodeAssetSkillPath)
    || !isOutside(pipelineSkill.episodeAssetSkillRoot, projectRoot)) {
    throw workerError('PROJECT_ROOT_UNSAFE', '项目根不能与软件级 Skill 目录重叠');
  }
  const defaults = DEFAULT_TIMEOUTS[request.action];
  const totalTimeout = boundedTimeout(totalTimeoutMs, defaults.total, 'totalTimeoutMs');
  const idleTimeout = boundedTimeout(idleTimeoutMs, defaults.idle, 'idleTimeoutMs');
  const retryLimit = boundedRetryLimit(networkRetryLimit);
  const controller = new AbortController();
  let abortError = null;
  let idleTimer = null;
  let totalTimer = null;
  let externalAbort = null;
  let rejectTimeout;
  const timeoutPromise = new Promise((_, reject) => { rejectTimeout = reject; });
  const abort = (code, message) => {
    if (abortError) return;
    abortError = workerError(code, message);
    controller.abort(abortError);
    rejectTimeout(abortError);
  };
  const resetIdleTimer = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => abort('CODEX_IDLE_TIMEOUT', 'Codex Agent 长时间没有响应，任务已停止'), idleTimeout);
  };
  totalTimer = setTimeout(() => abort('CODEX_TOTAL_TIMEOUT', 'Codex Agent 超过总时限，任务已停止'), totalTimeout);
  resetIdleTimer();
  if (signal) {
    externalAbort = () => abort('CODEX_INTERRUPTED', 'Codex Agent 任务已中断');
    if (signal.aborted) externalAbort();
    else signal.addEventListener('abort', externalAbort, { once: true });
  }

  let progressEvents = 0;
  let progressTruncated = false;
  let lastProgressMessage = '';
  const emitProgress = (message) => {
    if (!message || message === lastProgressMessage) return;
    lastProgressMessage = message;
    if (progressEvents < MAX_PROGRESS_EVENTS) {
      emit(message);
      progressEvents += 1;
    } else if (!progressTruncated) {
      emit('中间进度较多，后续仅保留最终回执');
      progressTruncated = true;
    }
  };

  const createSdk = async () => {
    try {
      const codex = await createCodex();
      if (!codex || typeof codex.startThread !== 'function') {
        throw workerError('CODEX_SDK_UNAVAILABLE', 'Codex SDK 运行时不完整');
      }
      return codex;
    } catch (error) {
      throw classifyRuntimeError(error);
    }
  };

  const loadAnalysisProgress = async () => {
    try {
      return normalizeAnalysisProgress(await readAnalysisProgress(projectRoot));
    } catch (error) {
      if (error instanceof CodexAgentWorkerError) throw error;
      throw workerError('ANALYSIS_PROGRESS_UNAVAILABLE', '逐集分析进度不可用', error);
    }
  };

  const runThread = createCodexThreadRunner({
    projectRoot,
    runtimeConfig: request.runtimeConfig,
    signal: controller.signal,
    retryLimit,
    abort,
    getAbortError: () => abortError,
    resetIdleTimer,
    emitProgress
  });

  const consume = async () => {
    const modelLabel = request.runtimeConfig?.model ?? await resolveModelLabel();
    const reasoningLabel = request.runtimeConfig?.reasoningEffort;
    const runtimeLabel = reasoningLabel ? `${modelLabel} / ${reasoningLabel}` : modelLabel;
    emitProgress(request.action === 'analyze-screenplay'
      ? `分析模型：${runtimeLabel}；开始逐集分析`
      : `Codex 配置：${runtimeLabel}；开始执行`);
    if (request.action === 'analyze-screenplay') {
      const screenplayRoot = await resolveProjectScreenplayRoot(projectRoot);
      let progress = await loadAnalysisProgress();
      const totalEpisodes = progress.discoveredEpisodes.length;
      let episode = nextAnalysisEpisode(progress);
      let processedCount = 0;
      let codex = null;
      while (episode !== null) {
        resetIdleTimer();
        emitProgress(`正在分析第 ${episode} 集（${progress.completedEpisodes.length + 1}/${totalEpisodes}）`);
        await prepareAnalysisEpisode({
          projectRoot,
          episode,
          resume: progress.currentEpisode === episode,
          signal: controller.signal,
          onActivity: resetIdleTimer,
          onProgress: emitProgress
        });
        if (abortError) throw abortError;
        codex ??= await createSdk();
        const basePrompt = promptForAnalysisEpisode(
          episode, pipelineSkill, projectRoot, screenplayRoot
        );
        let prompt = basePrompt;
        let parsed = null;
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          const finalMessage = await runThread({
            codex,
            prompt,
            outputSchema: resultSchema(request.action, episode),
            sandboxMode: 'read-only',
            strictAnalysis: true
          });
          try {
            parsed = parseFinalResult(finalMessage, request.action, projectRoot, episode);
            if (parsed.processedCount !== 1 || parsed.analysis?.episode !== episode) {
              throw workerError('INVALID_AGENT_RESULT', `第 ${episode} 集回执必须且只能计入一集`);
            }
            await verifySoftwarePipelineSkill(pipelineSkill);
            await commitAnalysisEpisode({
              projectRoot,
              episode,
              analysis: parsed.analysis,
              signal: controller.signal,
              onActivity: resetIdleTimer,
              onProgress: emitProgress
            });
            break;
          } catch (error) {
            const retryProgress = analysisReceiptRetryProgress(error?.code, episode);
            if (!retryProgress || attempt === 2) throw error;
            prompt = promptForAnalysisRetry(basePrompt);
            emitProgress(retryProgress);
          }
        }
        if (abortError) throw abortError;
        const committed = await loadAnalysisProgress();
        verifyEpisodeCommit(progress, committed, episode);
        processedCount += 1;
        emitProgress(`第 ${episode} 集分析已完成并计入累计记录（${committed.completedEpisodes.length}/${totalEpisodes}）`);
        progress = committed;
        episode = nextAnalysisEpisode(progress);
      }
      const result = Object.freeze({
        completed: true,
        action: request.action,
        summary: processedCount
          ? `已逐集完成并累计 ${processedCount} 集分析`
          : `全部 ${totalEpisodes} 集分析均已完成，无需重复处理`,
        processedCount,
        softwareSkill: publicSkillReceipt(pipelineSkill)
      });
      emit(`KA_AGENT_RESULT ${JSON.stringify(result)}`);
      return result;
    }
    if (request.action === 'complete-asset-visual-specs') {
      let state = await runVisualSpecScript({
        projectRoot, command: 'start', signal: controller.signal, onActivity: resetIdleTimer
      });
      let processedCount = 0;
      let codex = null;
      emitProgress(`资产设定生成准备完成（${state.completed}/${state.total}）`);
      while (!state.done) {
        const current = await runVisualSpecScript({
          projectRoot, command: 'next', signal: controller.signal, onActivity: resetIdleTimer
        });
        if (current.done) {
          state = current;
          break;
        }
        const categoryLabel = {
          characters: '角色', creatures: '生物', extras: '群演', scenes: '场景', props: '道具'
        }[current.asset?.category];
        if (!categoryLabel || !current.asset?.assetId || !current.requestToken || !current.worldOverview) {
          throw workerError('VISUAL_SPECS_PIPELINE_FAILED', '本地脚本返回的当前资产结构无效');
        }
        emitProgress(`正在生成${categoryLabel} ${current.asset.assetId} 的资产设定（${current.completed + 1}/${current.total}）`);
        codex ??= await createSdk();
        const finalMessage = await runThread({
          codex,
          prompt: visualSpecPrompt(current),
          outputSchema: visualSpecResultSchema(current),
          sandboxMode: 'read-only',
          strictVisualSpec: true
        });
        const visualResult = parseAgentJson(finalMessage, '资产视觉规格');
        validateSchemaValue(visualResult, visualSpecResultSchema(current));
        if (!visualResult.completed) {
          throw workerError('AGENT_REPORTED_INCOMPLETE', sanitizeAgentText(visualResult.summary, projectRoot));
        }
        await verifySoftwarePipelineSkill(pipelineSkill);
        state = await runVisualSpecScript({
          projectRoot,
          command: 'commit',
          payload: {
            requestToken: visualResult.requestToken,
            assetId: visualResult.assetId,
            productionNotes: visualResult.productionNotes,
            inferenceBasis: visualResult.inferenceBasis
          },
          signal: controller.signal,
          onActivity: resetIdleTimer
        });
        processedCount += 1;
        emitProgress(`${categoryLabel} ${visualResult.assetId} 的资产设定已保存（${state.completed}/${state.total}）`);
      }
      const result = Object.freeze({
        completed: true,
        action: request.action,
        summary: processedCount
          ? `已完成 ${processedCount} 项资产视觉规格并写回累计记录`
          : '全部资产视觉规格均已完成，无需重复处理',
        processedCount,
        softwareSkill: publicSkillReceipt(pipelineSkill)
      });
      emit(`KA_AGENT_RESULT ${JSON.stringify(result)}`);
      return result;
    }
    if (request.action === 'build-world-overview') {
      let offset = 0;
      let expectedTotal = null;
      let expectedFingerprint = null;
      let draft = '';
      let processedCount = 0;
      let codex = null;
      while (offset !== null) {
        const page = await pageWorldRecords({
          projectRoot,
          offset,
          signal: controller.signal,
          onActivity: resetIdleTimer,
          onProgress: emitProgress
        });
        const emptyPage = validateWorldOverviewPage(page, offset);
        if (expectedTotal === null) {
          expectedTotal = page.total;
          expectedFingerprint = page.factsFingerprint;
        } else if (page.total !== expectedTotal || page.factsFingerprint !== expectedFingerprint) {
          throw workerError('WORLD_OVERVIEW_PIPELINE_FAILED', '世界观事实库在分页过程中发生变化');
        }
        if (emptyPage) {
          emitProgress('未发现稳定世界观事实；正在提交无全局约束总览');
          draft = EMPTY_WORLD_OVERVIEW_CONTENT;
          offset = null;
          continue;
        }
        emitProgress(`正在综合世界观事实 ${page.offset + 1}–${page.offset + page.records.length}/${page.total}`);
        codex ??= await createSdk();
        const finalMessage = await runThread({
          codex,
          prompt: worldOverviewPagePrompt({ pipelineSkillPath: pipelineSkill.path, page, previousDraft: draft }),
          outputSchema: resultSchema(request.action),
          sandboxMode: 'read-only',
          strictWorldOverview: true
        });
        const parsed = parseFinalResult(finalMessage, request.action, projectRoot);
        if (parsed.processedCount !== 1 || !parsed.worldOverview) {
          throw workerError('INVALID_AGENT_RESULT', '世界观分页回执必须且只能计入一页');
        }
        draft = parsed.worldOverview;
        processedCount += 1;
        if (processedCount > 10_000) {
          throw workerError('WORLD_OVERVIEW_PIPELINE_FAILED', '世界观分页数量超过固定上限');
        }
        offset = page.nextOffset;
      }
      draft = await commitWorldOverviewWithQualityRetry({
        projectRoot, pipelineSkill, draft, codex, createSdk, runThread, commitWorldOverview,
        signal: controller.signal, onActivity: resetIdleTimer, onProgress: emitProgress
      });
      const result = Object.freeze({
        completed: true,
        action: request.action,
        summary: processedCount
          ? `已完成 ${processedCount} 页世界观事实归并并正式提交`
          : '世界观事实为空；已正式提交无全局约束总览',
        processedCount,
        softwareSkill: publicSkillReceipt(pipelineSkill)
      });
      emit(`KA_AGENT_RESULT ${JSON.stringify(result)}`);
      return result;
    }
    if (request.action === 'classify-prompt-branches') {
      return runBranchClassificationAction({
        projectRoot,
        pipelineSkill,
        signal: controller.signal,
        createSession: createBranchClassificationSession,
        createSdk,
        runThread,
        resetIdleTimer,
        emitProgress,
        emit
      });
    }

    throw workerError('ACTION_NOT_ALLOWED', '固定 worker 没有为当前动作配置执行路径');
  };

  try {
    return await Promise.race([consume(), timeoutPromise]);
  } finally {
    clearTimeout(idleTimer);
    clearTimeout(totalTimer);
    if (signal && externalAbort) signal.removeEventListener('abort', externalAbort);
  }
}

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
  'classify-prompt-branches': new Set([
    'classify-prompt-branches:excel'
  ])
});

const workerActionAuthorizedByLease = (workerAction, lease) => (
  WORKER_LEASE_AUTHORIZATION[workerAction]?.has(`${lease?.action}:${lease?.phase}`) === true
);

export const runCodexAgentWorkerCli = async ({
  argv = process.argv,
  environment = process.env,
  signal = null,
  runAction = runCodexAgentAction,
  canonicalizeProject = canonicalProject,
  readExecutionLease = readProjectExecutionLease,
  classifyExecutionLease = classifyProjectExecutionLease
} = {}) => {
  if (!Array.isArray(argv) || argv.length !== 7) {
    throw workerError('INVALID_WORKER_INPUT', 'Agent worker 只接受固定动作、项目根、软件级 Skill 路径和模型配置');
  }
  const request = exactWorkerInput({
    action: argv[2],
    projectRoot: argv[3],
    runtimeConfig: {
      model: argv[5] || null,
      reasoningEffort: argv[6] || null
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
    throw workerError(
      'PROJECT_EXECUTION_ACTION_MISMATCH',
      'Agent worker 动作未获当前项目执行租约授权'
    );
  }
  return runWithProjectExecutionContext({ executionId, owner: 'pipeline' }, () => runAction(
    {
      action: request.action,
      projectRoot,
      runtimeConfig: request.runtimeConfig
    },
    { signal, pipelineSkillPath: argv[4] }
  ));
};

const cliMain = async () => {
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    await runCodexAgentWorkerCli({ signal: controller.signal });
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
  }
};

const isDirectExecution = process.argv[1]
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectExecution) {
  cliMain().catch((rawError) => {
    const error = classifyRuntimeError(rawError);
    const safe = {
      ok: false,
      code: error.code,
      message: sanitizeAgentText(error.message) || 'Codex Agent 任务失败'
    };
    process.stderr.write(`KA_AGENT_ERROR ${JSON.stringify(safe)}\n`);
    process.exitCode = error.code === 'CODEX_INTERRUPTED'
      ? 130
      : error.code === 'CODEX_TOTAL_TIMEOUT' || error.code === 'CODEX_IDLE_TIMEOUT'
        ? 124
        : 1;
  });
}
