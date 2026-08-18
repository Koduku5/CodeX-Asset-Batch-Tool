import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { createPromptBranchClassificationSession } from './prompt-branch-classification.mjs';
import {
  canonicalSoftwareScriptsRoot,
  DEFAULT_SOFTWARE_SCRIPTS_ROOT
} from './software-runtime-layout.mjs';
import { readCodexModelLabel } from './codex-runtime-config.mjs';
import {
  normalizeAnalysisProgress,
  readAnalysisProgressFile
} from './codex-agent/analysis-progress.mjs';
import { runBranchClassificationAction } from './codex-agent/branch-classification-action.mjs';
import {
  commitWorldOverviewWithQualityRetry,
  EMPTY_WORLD_OVERVIEW_CONTENT,
  validateWorldOverviewPage
} from './codex-agent/build-world-overview.mjs';
import { worldOverviewPagePrompt } from './codex-agent/world-overview-prompt.mjs';
import { visualSpecPrompt } from './codex-agent/complete-asset-visual-specs.mjs';
import { runScreenplayAnalysisAction } from './codex-agent/screenplay-analysis-action.mjs';
import { runScreenplayAnalysisV3Action } from './codex-agent/screenplay-analysis-v3-action.mjs';
import { resultSchema, visualSpecResultSchema } from './codex-agent/contracts.mjs';
import { isOutside } from './codex-agent/path-safety.mjs';
import {
  commitCoreferenceDecisionDefault,
  commitEpisodeCandidatesDefault,
  commitResidualCoreferenceDecisionDefault,
  commitSemanticBridgeDecisionDefault,
  commitWorldOverviewDefault,
  finalizeCoreferenceDefault,
  inspectEpisodeCandidatesDefault,
  pageWorldRecordsDefault,
  prepareCoreferenceCasesDefault,
  prepareResidualCasesDefault,
  prepareSemanticBridgesDefault,
  runVisualSpecScriptDefault,
  runAssetV3ScriptDefault,
  updateParallelAnalysisProgressDefault
} from './codex-agent/pipeline-bridge.mjs';
import {
  parseAgentJson,
  parseFinalResult,
  reconcileAnalysisAssetIdentities,
  validateSchemaValue
} from './codex-agent/result-validation.mjs';
import {
  publicSkillsReceipt,
  SOFTWARE_ASSET_VISUAL_SPEC_SKILL_PATH,
  SOFTWARE_EPISODE_ASSET_SKILL_PATH,
  SOFTWARE_SKILLS_REGISTRY_PATH,
  inspectSoftwareSkills,
  inspectV3SoftwareSkills,
  verifySoftwareSkills
} from './codex-agent/software-skill-integrity.mjs';
import { createCodexThreadRunner } from './codex-agent/thread-runner.mjs';
import { runCodexAgentWorkerCli as runCodexAgentWorkerCliDefault } from './codex-agent/worker-cli.mjs';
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
  loadDefaultCodex
} from './codex-agent/worker-runtime.mjs';

export {
  CODEX_AGENT_ACTIONS, CodexAgentWorkerError, SOFTWARE_ASSET_VISUAL_SPEC_SKILL_PATH,
  SOFTWARE_EPISODE_ASSET_SKILL_PATH, SOFTWARE_SKILLS_REGISTRY_PATH, readCodexModelLabel, reconcileAnalysisAssetIdentities, sanitizeAgentText
};

export async function runCodexAgentAction(input, {
  createCodex = loadDefaultCodex,
  createBranchClassificationSession = createPromptBranchClassificationSession,
  readAnalysisProgress = readAnalysisProgressFile,
  commitEpisodeCandidates = commitEpisodeCandidatesDefault,
  prepareSemanticBridges = prepareSemanticBridgesDefault,
  commitSemanticBridgeDecision = commitSemanticBridgeDecisionDefault,
  prepareCoreferenceCases = prepareCoreferenceCasesDefault,
  commitCoreferenceDecision = commitCoreferenceDecisionDefault,
  prepareResidualCases = prepareResidualCasesDefault,
  commitResidualCoreferenceDecision = commitResidualCoreferenceDecisionDefault,
  finalizeCoreference = finalizeCoreferenceDefault,
  inspectEpisodeCandidates = inspectEpisodeCandidatesDefault,
  updateParallelAnalysisProgress = updateParallelAnalysisProgressDefault,
  commitWorldOverview = commitWorldOverviewDefault,
  pageWorldRecords = pageWorldRecordsDefault,
  runVisualSpecScript = runVisualSpecScriptDefault,
  runAssetV3Script = runAssetV3ScriptDefault,
  resolveModelLabel = readCodexModelLabel,
  emit = (line) => process.stdout.write(`${line}\n`),
  softwareSkillsRegistryPath = SOFTWARE_SKILLS_REGISTRY_PATH,
  softwareScriptsRoot: configuredSoftwareScriptsRoot = DEFAULT_SOFTWARE_SCRIPTS_ROOT,
  signal = null,
  totalTimeoutMs,
  idleTimeoutMs,
  networkRetryLimit
} = {}) {
  if (typeof createCodex !== 'function' || typeof createBranchClassificationSession !== 'function'
    || typeof readAnalysisProgress !== 'function' || typeof resolveModelLabel !== 'function'
    || typeof commitEpisodeCandidates !== 'function' || typeof prepareSemanticBridges !== 'function'
    || typeof commitSemanticBridgeDecision !== 'function' || typeof prepareCoreferenceCases !== 'function'
    || typeof commitCoreferenceDecision !== 'function' || typeof prepareResidualCases !== 'function'
    || typeof commitResidualCoreferenceDecision !== 'function' || typeof finalizeCoreference !== 'function'
    || typeof inspectEpisodeCandidates !== 'function'
    || typeof updateParallelAnalysisProgress !== 'function'
    || typeof commitWorldOverview !== 'function'
    || typeof pageWorldRecords !== 'function'
    || typeof runVisualSpecScript !== 'function'
    || typeof runAssetV3Script !== 'function'
    || typeof emit !== 'function') {
    throw new TypeError('worker dependencies must be functions');
  }
  const request = exactWorkerInput(input);
  const projectRoot = await canonicalProject(request.projectRoot);
  let softwareScriptsRoot;
  try {
    softwareScriptsRoot = await canonicalSoftwareScriptsRoot(configuredSoftwareScriptsRoot, {
      projectRoot
    });
  } catch (error) {
    throw workerError(
      error?.code === 'SOFTWARE_SCRIPTS_UNSAFE'
        ? 'SOFTWARE_SCRIPTS_UNSAFE'
        : 'SOFTWARE_SCRIPTS_UNAVAILABLE',
      error?.message || '软件级 scripts 根不可用',
      error
    );
  }
  const softwareSkills = await (request.action === 'analyze-screenplay-v3'
    ? inspectV3SoftwareSkills(softwareSkillsRegistryPath)
    : inspectSoftwareSkills(softwareSkillsRegistryPath));
  if (!isOutside(projectRoot, softwareSkills.skillsRoot)
    || !isOutside(softwareSkills.skillsRoot, projectRoot)) {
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

  const bindSoftwareRuntime = (operation) => (operationInput) => operation({
    ...operationInput,
    softwareScriptsRoot
  });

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
    const configuredConcurrency = request.runtimeConfig?.analysisConcurrency ?? 3;
    emitProgress(request.action === 'analyze-screenplay' || request.action === 'analyze-screenplay-v3'
      ? `分析模型：${runtimeLabel}；并发上限 ${configuredConcurrency} 路；开始逐集分析`
      : request.action === 'classify-prompt-branches'
        ? `Codex 配置：${runtimeLabel}；并发上限 ${configuredConcurrency} 路；开始提示词分支判断`
        : `Codex 配置：${runtimeLabel}；开始执行`);
    if (request.action === 'analyze-screenplay') {
      const progress = await loadAnalysisProgress();
      if (progress.analysisProtocolVersion !== 2) {
        if (progress.completedEpisodes.length !== progress.discoveredEpisodes.length) {
          throw workerError(
            'ANALYSIS_PROTOCOL_OBSOLETE',
            '旧版逐集分析尚未完成；请备份项目并重新切分，软件不会再把旧版 Prompt 发送给 SDK'
          );
        }
        const result = Object.freeze({
          completed: true, action: request.action,
          summary: `旧版项目的全部 ${progress.discoveredEpisodes.length} 集分析均已完成，无需启动 SDK`,
          processedCount: 0, softwareSkill: publicSkillsReceipt(softwareSkills)
        });
        emit(`KA_AGENT_RESULT ${JSON.stringify(result)}`);
        return result;
      }
      const commonAnalysisInput = {
        projectRoot, softwareSkills, progress, createSdk, runThread,
        signal: controller.signal, resetIdleTimer, emitProgress
      };
      const result = await runScreenplayAnalysisAction({
        ...commonAnalysisInput,
        codex: null,
        concurrency: request.runtimeConfig?.analysisConcurrency ?? 3,
        commitEpisodeCandidates: bindSoftwareRuntime(commitEpisodeCandidates),
        prepareSemanticBridges: bindSoftwareRuntime(prepareSemanticBridges),
        commitSemanticBridgeDecision: bindSoftwareRuntime(commitSemanticBridgeDecision),
        inspectEpisodeCandidates: bindSoftwareRuntime(inspectEpisodeCandidates),
        updateAnalysisProgress: bindSoftwareRuntime(updateParallelAnalysisProgress),
        prepareCoreferenceCases: bindSoftwareRuntime(prepareCoreferenceCases),
        commitCoreferenceDecision: bindSoftwareRuntime(commitCoreferenceDecision),
        prepareResidualCases: bindSoftwareRuntime(prepareResidualCases),
        commitResidualCoreferenceDecision: bindSoftwareRuntime(commitResidualCoreferenceDecision),
        finalizeCoreference: bindSoftwareRuntime(finalizeCoreference)
      });
      const publicResult = Object.freeze({
        ...result, softwareSkill: publicSkillsReceipt(softwareSkills)
      });
      emit(`KA_AGENT_RESULT ${JSON.stringify(publicResult)}`);
      return publicResult;
    }
    if (request.action === 'analyze-screenplay-v3') {
      const progress = await loadAnalysisProgress();
      const runId = 'active-v3';
      const result = await runScreenplayAnalysisV3Action({
        projectRoot, softwareSkills, progress, runId,
        concurrency: request.runtimeConfig?.analysisConcurrency ?? 3,
        createSdk, runThread,
        runAssetV3Script: bindSoftwareRuntime(runAssetV3Script),
        signal: controller.signal, resetIdleTimer, emitProgress
      });
      const publicResult = Object.freeze({
        ...result, softwareSkill: publicSkillsReceipt(softwareSkills)
      });
      emit(`KA_AGENT_RESULT ${JSON.stringify(publicResult)}`);
      return publicResult;
    }
    if (request.action === 'complete-asset-visual-specs') {
      let state = await runVisualSpecScript({
        projectRoot, softwareScriptsRoot, command: 'start',
        signal: controller.signal, onActivity: resetIdleTimer
      });
      let processedCount = 0;
      let codex = null;
      emitProgress(`资产设定生成准备完成（${state.completed}/${state.total}）`);
      while (!state.done) {
        const current = await runVisualSpecScript({
          projectRoot, softwareScriptsRoot, command: 'next',
          signal: controller.signal, onActivity: resetIdleTimer
        });
        if (current.done) {
          state = current;
          break;
        }
        const categoryLabel = {
          characters: '角色', creatures: '生物', extras: '群演', scenes: '场景', props: '道具'
        }[current.asset?.category];
        const worldContext = current.asset?.worldContext;
        if (!categoryLabel || !current.asset?.assetId || !current.requestToken
          || !worldContext || worldContext.assetId !== current.asset.assetId
          || typeof worldContext.globalFrame !== 'string'
          || !worldContext.globalFrame.trim()
          || !Array.isArray(worldContext.relevantWorldFacts)) {
          throw workerError('VISUAL_SPECS_PIPELINE_FAILED', '本地脚本返回的当前资产结构无效');
        }
        emitProgress(`正在生成${categoryLabel} ${current.asset.assetId} 的资产设定（${current.completed + 1}/${current.total}）`);
        codex ??= await createSdk();
        const finalMessage = await runThread({
          codex,
          prompt: visualSpecPrompt(current),
          outputSchema: visualSpecResultSchema(current),
          sandboxMode: 'read-only',
          strictVisualSpec: true,
          workingDirectory: softwareSkills.skillsRoot,
          strictSkillReadPath: softwareSkills.assetVisualSpecSkillPath,
          strictSkillReferencePaths: [
            softwareSkills.assetVisualSpecReferencePaths[current.asset.category]
          ]
        });
        const visualResult = parseAgentJson(finalMessage, '资产视觉规格');
        validateSchemaValue(visualResult, visualSpecResultSchema(current));
        if (!visualResult.completed) {
          throw workerError('AGENT_REPORTED_INCOMPLETE', sanitizeAgentText(visualResult.summary, projectRoot));
        }
        await verifySoftwareSkills(softwareSkills);
        state = await runVisualSpecScript({
          projectRoot,
          softwareScriptsRoot,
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
        softwareSkill: publicSkillsReceipt(softwareSkills)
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
          softwareScriptsRoot,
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
          prompt: worldOverviewPagePrompt({ page, previousDraft: draft }),
          outputSchema: resultSchema(request.action),
          sandboxMode: 'read-only',
          strictWorldOverview: true,
          workingDirectory: softwareSkills.skillsRoot,
          strictSkillReadPath: softwareSkills.worldOverviewSkillPath,
          strictSkillLabel: '世界观总览汇总',
          strictSkillErrorPrefix: 'WORLD_OVERVIEW_SKILL'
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
        projectRoot, softwareSkills, draft, codex, createSdk, runThread,
        commitWorldOverview: bindSoftwareRuntime(commitWorldOverview),
        signal: controller.signal, onActivity: resetIdleTimer, onProgress: emitProgress
      });
      const result = Object.freeze({
        completed: true,
        action: request.action,
        summary: processedCount
          ? `已完成 ${processedCount} 页世界观事实归并并正式提交`
          : '世界观事实为空；已正式提交无全局约束总览',
        processedCount,
        softwareSkill: publicSkillsReceipt(softwareSkills)
      });
      emit(`KA_AGENT_RESULT ${JSON.stringify(result)}`);
      return result;
    }
    if (request.action === 'classify-prompt-branches') {
      return runBranchClassificationAction({
        projectRoot,
        softwareSkills,
        signal: controller.signal,
        createSession: (root, options) => createBranchClassificationSession(root, {
          ...options,
          softwareScriptsRoot
        }),
        createSdk,
        runThread,
        resetIdleTimer,
        emitProgress,
        emit,
        concurrency: configuredConcurrency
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

export const runCodexAgentWorkerCli = (options = {}) => runCodexAgentWorkerCliDefault({
  ...options,
  runAction: options.runAction ?? runCodexAgentAction
});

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
