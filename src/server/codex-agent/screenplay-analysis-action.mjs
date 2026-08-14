import { runAdaptivePool } from './adaptive-concurrency.mjs';
import {
  candidateExtractionPrompt,
  candidateExtractionRetryPrompt,
  coreferenceResolutionPrompt
} from './analyze-screenplay.mjs';
import { candidateResultSchema, coreferenceDecisionSchema } from './contracts.mjs';
import {
  readCoreferenceCase, readCoreferenceRules, readEpisodeCandidateInput
} from './coreference-inputs.mjs';
import {
  validateCandidateAnalysisSemantics,
  validateCoreferenceDecisionSemantics
} from './coreference-result-validation.mjs';
import { parseAgentJson, validateSchemaValue } from './result-validation.mjs';
import { verifySoftwarePipelineSkill } from './software-skill-integrity.mjs';
import { workerError } from './worker-errors.mjs';


const parseCandidateReceipt = (text, schema, episode) => {
  const value = parseAgentJson(text, `第 ${episode} 集候选分析`);
  validateSchemaValue(value, schema);
  if (!value.completed || value.processedCount !== 1 || value.analysis?.episode !== episode) {
    throw workerError('INVALID_AGENT_RESULT', `第 ${episode} 集候选回执必须且只能计入一集`);
  }
  return validateCandidateAnalysisSemantics(value.analysis);
};

const poolOptions = ({ concurrency, adaptiveState, signal, emitProgress, phase }) => ({
  maxConcurrency: concurrency,
  initialConcurrency: adaptiveState.current,
  retryLimit: 3,
  signal,
  onConcurrencyChange: ({ concurrency: current, reason }) => {
    adaptiveState.current = current;
    emitProgress(reason === 'rate-limit'
      ? `${phase}遇到速率限制，自动降为 ${current} 路并发`
      : `${phase}连续成功，恢复为 ${current} 路并发`
    );
  },
  onRetry: ({ attempt }) => emitProgress(`${phase}限流任务正在有界重试（${attempt}/3）`)
});

export async function runScreenplayAnalysisAction({
  projectRoot,
  pipelineSkill,
  progress,
  concurrency,
  codex,
  createSdk,
  runThread,
  inspectEpisodeCandidates,
  updateAnalysisProgress,
  commitEpisodeCandidates,
  prepareCoreferenceCases,
  commitCoreferenceDecision,
  finalizeCoreference,
  signal,
  resetIdleTimer,
  emitProgress,
  readRules = readCoreferenceRules,
  readEpisodeInput = readEpisodeCandidateInput,
  readCase = readCoreferenceCase,
  verifySkill = verifySoftwarePipelineSkill
}) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 12) {
    throw workerError('INVALID_WORKER_INPUT', '并发会话数无效');
  }
  if (typeof updateAnalysisProgress !== 'function') {
    throw workerError('INVALID_WORKER_INPUT', '并发分析进度脚本不可用');
  }
  let sdk = codex ?? null;
  const ensureSdk = async () => {
    if (sdk) return sdk;
    if (typeof createSdk !== 'function') {
      throw workerError('INVALID_WORKER_INPUT', 'Codex SDK 创建器不可用');
    }
    sdk = await createSdk();
    return sdk;
  };
  let mutationTail = Promise.resolve();
  const serializeMutation = (operation) => {
    const result = mutationTail.then(operation);
    mutationTail = result.catch(() => {});
    return result;
  };
  const updateProgress = (event, argumentsList = [], completedEpisodes = null) => (
    updateAnalysisProgress({
      projectRoot, event, argumentsList, completedEpisodes,
      signal, onActivity: resetIdleTimer
    })
  );
  const checkpoint = await inspectEpisodeCandidates({
    projectRoot, signal, onActivity: resetIdleTimer
  });
  if (!Array.isArray(checkpoint.completedEpisodes)) {
    throw workerError('ANALYSIS_PIPELINE_FAILED', '候选检查点脚本回执无效');
  }
  const alreadyCandidates = new Set(checkpoint.completedEpisodes);
  const discoveredEpisodes = new Set(progress.discoveredEpisodes);
  if (alreadyCandidates.size !== checkpoint.completedEpisodes.length
    || [...alreadyCandidates].some((episode) => !discoveredEpisodes.has(episode))) {
    throw workerError('ANALYSIS_PIPELINE_FAILED', '候选检查点集数清单无效');
  }
  await updateProgress('candidate-sync', [], checkpoint.completedEpisodes);
  const episodes = progress.discoveredEpisodes.filter((episode) => !alreadyCandidates.has(episode));
  const rules = await readRules(projectRoot);
  const adaptiveState = { current: concurrency };
  const candidateCompleted = new Set(checkpoint.completedEpisodes);
  emitProgress(
    `候选提取：已完成 ${candidateCompleted.size}/${progress.discoveredEpisodes.length} 集，`
    + `${episodes.length} 集待处理，最大 ${concurrency} 路并发`
  );
  await runAdaptivePool(episodes, async (episode) => {
    resetIdleTimer();
    await serializeMutation(() => updateProgress('candidate-start', [episode]));
    const input = await readEpisodeInput(projectRoot, episode);
    const schema = candidateResultSchema({
      episode, source: input.raw.source, blockIds: input.blockIds, rules
    });
    let analysis = null;
    const basePrompt = candidateExtractionPrompt({
      rawEpisode: input.raw,
      episodeSkillContent: pipelineSkill.episodeAssetSkillContent
    });
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const message = await runThread({
        codex: await ensureSdk(),
        prompt: attempt === 1 ? basePrompt : candidateExtractionRetryPrompt(basePrompt),
        outputSchema: schema,
        sandboxMode: 'read-only',
        strictCoreference: true
      });
      try {
        analysis = parseCandidateReceipt(message, schema, episode);
        await verifySkill(pipelineSkill);
        await serializeMutation(async () => {
          await commitEpisodeCandidates({
            projectRoot, episode, analysis, signal, onActivity: resetIdleTimer
          });
          candidateCompleted.add(episode);
          await updateProgress('candidate-complete', [episode]);
        });
        break;
      } catch (error) {
        if (attempt === 2 || error?.code !== 'INVALID_AGENT_RESULT') throw error;
        emitProgress(`第 ${episode} 集候选回执未通过固定校验，正在重试（2/2）`);
      }
    }
    emitProgress(
      `第 ${episode} 集候选已安全保存（${candidateCompleted.size}/${progress.discoveredEpisodes.length}）`
    );
    return episode;
  }, poolOptions({ concurrency, adaptiveState, signal, emitProgress, phase: '候选提取' }));

  await updateProgress('coreference-preparing');
  emitProgress('候选屏障已满足；正在由脚本执行枚举、正则和多通道召回');
  const prepared = await prepareCoreferenceCases({
    projectRoot, signal, onActivity: resetIdleTimer
  });
  if (!Array.isArray(prepared.cases) || !Array.isArray(prepared.completedCaseIds)) {
    throw workerError('ANALYSIS_PIPELINE_FAILED', '身份与视觉形态案件准备脚本回执无效');
  }
  const caseIds = new Set(prepared.cases.map((descriptor) => descriptor.caseId));
  const completedCaseIds = new Set(prepared.completedCaseIds);
  if (completedCaseIds.size !== prepared.completedCaseIds.length
    || [...completedCaseIds].some((caseId) => !caseIds.has(caseId))) {
    throw workerError('ANALYSIS_PIPELINE_FAILED', '身份与视觉形态回执检查点清单无效');
  }
  const pendingCases = prepared.cases.filter((descriptor) => !completedCaseIds.has(descriptor.caseId));
  await updateProgress('coreference-resolving', [prepared.cases.length, completedCaseIds.size]);
  emitProgress(
    `身份与视觉形态召回完成：${prepared.candidateCount} 个候选，${prepared.cases.length} 个案件，`
    + `${completedCaseIds.size} 个有效回执已复用`
  );
  await runAdaptivePool(pendingCases, async (descriptor) => {
    resetIdleTimer();
    const casePackage = await readCase(projectRoot, descriptor);
    const schema = coreferenceDecisionSchema(casePackage);
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const message = await runThread({
        codex: await ensureSdk(),
        prompt: coreferenceResolutionPrompt(casePackage),
        outputSchema: schema,
        sandboxMode: 'read-only',
        strictCoreference: true
      });
      try {
        const decision = parseAgentJson(message, `身份与视觉形态案件 ${descriptor.caseId}`);
        validateSchemaValue(decision, schema);
        validateCoreferenceDecisionSemantics(decision, casePackage);
        await verifySkill(pipelineSkill);
        await serializeMutation(async () => {
          await commitCoreferenceDecision({
            projectRoot, caseId: descriptor.caseId, decision, signal, onActivity: resetIdleTimer
          });
          completedCaseIds.add(descriptor.caseId);
          await updateProgress('case-complete', [completedCaseIds.size]);
        });
        break;
      } catch (error) {
        if (attempt === 2 || error?.code !== 'INVALID_AGENT_RESULT') throw error;
        emitProgress(`身份与视觉形态案件 ${descriptor.caseId} 回执未通过固定校验，正在重试（2/2）`);
      }
    }
    emitProgress(
      `身份与视觉形态案件 ${descriptor.caseId} 已校验保存（${completedCaseIds.size}/${prepared.cases.length}）`
    );
    return descriptor.caseId;
  }, poolOptions({ concurrency, adaptiveState, signal, emitProgress, phase: '身份与视觉形态消解' }));

  await updateProgress('finalizing');
  emitProgress('全部身份与视觉形态回执到齐；正在由脚本串行校验并分配 entityId 与 assetId');
  await verifySkill(pipelineSkill);
  const receipt = await finalizeCoreference({
    projectRoot, signal, onActivity: resetIdleTimer
  });
  return Object.freeze({
    completed: true,
    action: 'analyze-screenplay',
    summary: `已完成 ${receipt.episodes} 集候选分析、${receipt.caseCount} 个身份与视觉形态案件和 ${receipt.formalAssetCount} 项正式资产累计`,
    processedCount: episodes.length,
    softwareSkill: null,
    metrics: Object.freeze({
      candidateCount: receipt.candidateCount,
      caseCount: receipt.caseCount,
      entityCount: receipt.entityCount,
      visualFormCount: receipt.visualFormCount,
      formalAssetCount: receipt.formalAssetCount,
      mergedCandidateCount: receipt.mergedCandidateCount,
      pendingCount: receipt.pendingCount,
      concurrency
    })
  });
}
