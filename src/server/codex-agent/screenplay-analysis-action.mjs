import { runAdaptivePool } from './adaptive-concurrency.mjs';
import { candidateExtractionPrompt } from './episode-candidate-prompt.mjs';
import { coreferenceResolutionPrompt } from './coreference-resolution-prompt.mjs';
import { semanticBridgePrompt } from './semantic-bridge-prompt.mjs';
import {
  candidateResultSchema, coreferenceDecisionSchema, semanticBridgeDecisionSchema
} from './contracts.mjs';
import {
  readCoreferenceCase, readCoreferenceRules, readEpisodeCandidateInput,
  readResidualCase as readResidualCaseDefault,
  readSemanticBridgePackage
} from './coreference-inputs.mjs';
import {
  validateCandidateAnalysisSemantics,
  validateCoreferenceDecisionSemantics,
  validateSemanticBridgeDecisionSemantics
} from './coreference-result-validation.mjs';
import { parseAgentJson, validateSchemaValue } from './result-validation.mjs';
import { verifySoftwareSkills } from './software-skill-integrity.mjs';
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

const semanticBridgeReferencePaths = (softwareSkills, bridgePackage) => {
  const configured = softwareSkills.crossEpisodeIdentityReferencePaths;
  if (!configured || typeof configured !== 'object') {
    throw workerError('SKILL_UNAVAILABLE', '跨集身份线索查找 reference 不可用');
  }
  const selected = new Set();
  for (const component of bridgePackage.components ?? []) {
    for (const candidate of component.candidates ?? []) {
      let key;
      if (candidate.category === 'characters' || candidate.category === 'extras') {
        key = 'charactersExtras';
      } else if (candidate.category === 'creatures') {
        key = 'creatures';
      } else if (candidate.category === 'props') {
        key = 'props';
      } else {
        throw workerError('ANALYSIS_INPUT_INVALID', '跨集身份线索案件含不支持的候选类别');
      }
      const expectedBucket = candidate.category === 'props' ? 'props' : 'subjects';
      if (bridgePackage.bucket !== expectedBucket) {
        throw workerError('ANALYSIS_INPUT_INVALID', '跨集身份线索案件候选类别与召回域不一致');
      }
      selected.add(configured[key]);
    }
  }
  selected.add(configured.aliasClaims);
  return [...selected];
};

const identityVisualReferencePath = (softwareSkills, casePackage) => {
  const referencePath = softwareSkills.identityVisualResolutionReferencePaths?.[
    casePackage.category
  ];
  if (typeof referencePath !== 'string') {
    throw workerError('SKILL_UNAVAILABLE', '主体身份与视觉形态分组 reference 不可用');
  }
  return referencePath;
};

export async function runScreenplayAnalysisAction({
  projectRoot,
  softwareSkills,
  progress,
  concurrency,
  codex,
  createSdk,
  runThread,
  inspectEpisodeCandidates,
  updateAnalysisProgress,
  commitEpisodeCandidates,
  prepareSemanticBridges,
  commitSemanticBridgeDecision,
  prepareCoreferenceCases,
  commitCoreferenceDecision,
  prepareResidualCases,
  commitResidualCoreferenceDecision,
  finalizeCoreference,
  signal,
  resetIdleTimer,
  emitProgress,
  readRules = readCoreferenceRules,
  readEpisodeInput = readEpisodeCandidateInput,
  readCase = readCoreferenceCase,
  readBridge = readSemanticBridgePackage,
  readResidualCase = readResidualCaseDefault,
  verifySkills = verifySoftwareSkills
}) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 12) {
    throw workerError('INVALID_WORKER_INPUT', '并发会话数无效');
  }
  if (typeof updateAnalysisProgress !== 'function') {
    throw workerError('INVALID_WORKER_INPUT', '并发分析进度脚本不可用');
  }
  if (typeof prepareSemanticBridges !== 'function'
    || typeof commitSemanticBridgeDecision !== 'function') {
    throw workerError('INVALID_WORKER_INPUT', '跨集身份线索准备与回执脚本不可用');
  }
  if (typeof prepareResidualCases !== 'function'
    || typeof commitResidualCoreferenceDecision !== 'function'
    || typeof readResidualCase !== 'function') {
    throw workerError('INVALID_WORKER_INPUT', '有界残余案件脚本不可用');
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
  const runIdentityVisualGroupingPool = ({
    descriptors,
    readCasePackage,
    commitDecision,
    completedCaseIds,
    totalCaseCount,
    completionEvent,
    decisionLabel,
    progressLabel,
    phase
  }) => runAdaptivePool(descriptors, async (descriptor) => {
    resetIdleTimer();
    const casePackage = await readCasePackage(projectRoot, descriptor);
    const schema = coreferenceDecisionSchema(casePackage);
    let validationFailure = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const message = await runThread({
        codex: await ensureSdk(),
        prompt: coreferenceResolutionPrompt(casePackage, validationFailure),
        outputSchema: schema,
        sandboxMode: 'read-only',
        strictCoreference: true,
        workingDirectory: softwareSkills.skillsRoot,
        strictSkillReadPath: softwareSkills.identityVisualResolutionSkillPath,
        strictSkillReferencePaths: [identityVisualReferencePath(softwareSkills, casePackage)],
        strictSkillLabel: '主体身份与视觉形态分组',
        strictSkillErrorPrefix: 'IDENTITY_VISUAL_RESOLUTION_SKILL'
      });
      try {
        const decision = parseAgentJson(message, `${decisionLabel} ${descriptor.caseId}`);
        validateSchemaValue(decision, schema);
        validateCoreferenceDecisionSemantics(decision, casePackage);
        await verifySkills(softwareSkills);
        await serializeMutation(async () => {
          await commitDecision({
            projectRoot, caseId: descriptor.caseId, decision,
            signal, onActivity: resetIdleTimer
          });
          completedCaseIds.add(descriptor.caseId);
          await updateProgress(completionEvent, [completedCaseIds.size]);
        });
        break;
      } catch (error) {
        if (attempt === 2 || error?.code !== 'INVALID_AGENT_RESULT') throw error;
        validationFailure = error;
        emitProgress(`${progressLabel} ${descriptor.caseId} 回执未通过固定校验，正在重试（2/2）`);
      }
    }
    emitProgress(
      `${progressLabel} ${descriptor.caseId} 已校验保存（${completedCaseIds.size}/${totalCaseCount}）`
    );
    return descriptor.caseId;
  }, poolOptions({ concurrency, adaptiveState, signal, emitProgress, phase }));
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
      episode, source: input.raw.source, blockIds: input.blockIds
    });
    const basePrompt = candidateExtractionPrompt({ rawEpisode: input.raw });
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const message = await runThread({
        codex: await ensureSdk(),
        prompt: basePrompt,
        outputSchema: schema,
        sandboxMode: 'read-only',
        strictCoreference: true,
        workingDirectory: softwareSkills.skillsRoot,
        strictSkillReadPath: softwareSkills.episodeAssetSkillPath,
        strictSkillReferencePaths: softwareSkills.episodeAssetReferencePaths
      });
      try {
        const analysis = parseCandidateReceipt(message, schema, episode);
        await verifySkills(softwareSkills);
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
      `第 ${episode} 集候选已保存（${candidateCompleted.size}/${progress.discoveredEpisodes.length}）`
    );
    return episode;
  }, poolOptions({ concurrency, adaptiveState, signal, emitProgress, phase: '候选提取' }));

  await updateProgress('coreference-preparing');
  if (rules.semanticBridge) {
    emitProgress('候选屏障已满足；正在准备跨集身份线索查找组件包');
    const bridgePreparation = await prepareSemanticBridges({
      projectRoot, signal, onActivity: resetIdleTimer
    });
    if (!Array.isArray(bridgePreparation.packages)
      || !Array.isArray(bridgePreparation.completedBridgeIds)) {
      throw workerError('ANALYSIS_PIPELINE_FAILED', '跨集身份线索案件准备脚本回执无效');
    }
    const bridgeIds = new Set(
      bridgePreparation.packages.map((descriptor) => descriptor.bridgeId)
    );
    const completedBridgeIds = new Set(bridgePreparation.completedBridgeIds);
    if (bridgeIds.size !== bridgePreparation.packages.length
      || completedBridgeIds.size !== bridgePreparation.completedBridgeIds.length
      || [...completedBridgeIds].some((bridgeId) => !bridgeIds.has(bridgeId))) {
      throw workerError('ANALYSIS_PIPELINE_FAILED', '跨集身份线索回执检查点清单无效');
    }
    const pendingBridges = bridgePreparation.packages.filter(
      (descriptor) => !completedBridgeIds.has(descriptor.bridgeId)
    );
    emitProgress(
      `跨集身份线索查找：${bridgePreparation.packages.length} 个全局组件包并行检查，`
      + `${completedBridgeIds.size} 个有效回执已复用`
    );
    await runAdaptivePool(pendingBridges, async (descriptor) => {
      resetIdleTimer();
      const bridgePackage = await readBridge(projectRoot, descriptor);
      const schema = semanticBridgeDecisionSchema(bridgePackage);
      let validationFailure = null;
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        const message = await runThread({
          codex: await ensureSdk(),
          prompt: semanticBridgePrompt(bridgePackage, validationFailure),
          outputSchema: schema,
          sandboxMode: 'read-only',
          strictCoreference: true,
          workingDirectory: softwareSkills.skillsRoot,
          strictSkillReadPath: softwareSkills.crossEpisodeIdentitySkillPath,
          strictSkillReferencePaths: semanticBridgeReferencePaths(
            softwareSkills, bridgePackage
          ),
          strictSkillLabel: '跨集身份线索查找',
          strictSkillErrorPrefix: 'CROSS_EPISODE_IDENTITY_SKILL'
        });
        try {
          const decision = parseAgentJson(message, `跨集身份线索案件 ${descriptor.bridgeId}`);
          validateSchemaValue(decision, schema);
          validateSemanticBridgeDecisionSemantics(decision, bridgePackage);
          await verifySkills(softwareSkills);
          await commitSemanticBridgeDecision({
            projectRoot, bridgeId: descriptor.bridgeId, decision,
            signal, onActivity: resetIdleTimer
          });
          completedBridgeIds.add(descriptor.bridgeId);
          break;
        } catch (error) {
          if (attempt === 2 || error?.code !== 'INVALID_AGENT_RESULT') throw error;
          validationFailure = error;
          emitProgress(`跨集身份线索案件 ${descriptor.bridgeId} 回执未通过固定校验，正在重试（2/2）`);
        }
      }
      emitProgress(
        `跨集身份线索案件 ${descriptor.bridgeId} 已保存（${completedBridgeIds.size}/${bridgePreparation.packages.length}）`
      );
      return descriptor.bridgeId;
    }, poolOptions({ concurrency, adaptiveState, signal, emitProgress, phase: '跨集身份线索查找' }));

    emitProgress('跨集身份线索查找完成；正在生成由精确称呼连接和跨集线索共同覆盖的主体与视觉形态案件');
  } else {
    emitProgress('候选屏障已满足；当前项目快照使用精确名称/别名倒排召回');
  }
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
  await runIdentityVisualGroupingPool({
    descriptors: pendingCases,
    readCasePackage: readCase,
    commitDecision: commitCoreferenceDecision,
    completedCaseIds,
    totalCaseCount: prepared.cases.length,
    completionEvent: 'case-complete',
    decisionLabel: '身份与视觉形态案件',
    progressLabel: '身份与视觉形态案件',
    phase: '身份与视觉形态消解'
  });

  // This is the only post-grouping pass. A fixed script builds bounded targets
  // from temporary entity summaries; there is no independent residual Agent.
  await updateProgress('residual-preparing');
  emitProgress('第一轮主体与视觉形态分组回执已到齐；正在由脚本从临时实体索引生成有限复查目标');
  const residualPrepared = await prepareResidualCases({
    projectRoot, signal, onActivity: resetIdleTimer
  });
  if (residualPrepared?.round !== 1
    || !Array.isArray(residualPrepared.cases)
    || !Array.isArray(residualPrepared.completedCaseIds)
    || !Number.isInteger(residualPrepared.targetCount)
    || residualPrepared.targetCount < 0) {
    throw workerError('ANALYSIS_PIPELINE_FAILED', '第二轮受影响案件准备脚本回执无效');
  }
  const residualCaseIds = new Set(
    residualPrepared.cases.map((descriptor) => descriptor.caseId)
  );
  const completedResidualCaseIds = new Set(residualPrepared.completedCaseIds);
  if (residualCaseIds.size !== residualPrepared.cases.length
    || completedResidualCaseIds.size !== residualPrepared.completedCaseIds.length
    || [...completedResidualCaseIds].some((caseId) => !residualCaseIds.has(caseId))) {
    throw workerError('ANALYSIS_PIPELINE_FAILED', '第二轮案件回执检查点清单无效');
  }
  const residualTargetCount = residualPrepared.targetCount;
  const residualCaseCount = residualPrepared.cases.length;
  const pendingResidualCases = residualPrepared.cases.filter(
    (descriptor) => !completedResidualCaseIds.has(descriptor.caseId)
  );
  await updateProgress('residual-resolving', [
    residualCaseCount, completedResidualCaseIds.size
  ]);
  emitProgress(
    residualCaseCount === 0
      ? '脚本未生成复查案件；将直接沿用第一轮主体与视觉形态分组结果'
      : `脚本生成 ${residualTargetCount} 个有限目标；${residualCaseCount} 个受影响案件将进入唯一第二轮主体与视觉形态分组`
  );
  if (pendingResidualCases.length > 0) {
    await runIdentityVisualGroupingPool({
      descriptors: pendingResidualCases,
      readCasePackage: readResidualCase,
      commitDecision: commitResidualCoreferenceDecision,
      completedCaseIds: completedResidualCaseIds,
      totalCaseCount: residualCaseCount,
      completionEvent: 'residual-case-complete',
      decisionLabel: '第二轮身份与视觉形态案件',
      progressLabel: '第二轮案件',
      phase: '受影响案件二次消解'
    });
  }

  await updateProgress('finalizing');
  emitProgress('全部身份与视觉形态回执到齐；正在由脚本串行校验并分配 entityId 与 assetId');
  await verifySkills(softwareSkills);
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
      residualTargetCount,
      residualCaseCount,
      concurrency
    })
  });
}
