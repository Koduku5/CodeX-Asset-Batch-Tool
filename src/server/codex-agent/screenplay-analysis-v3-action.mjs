import { runAdaptivePool } from './adaptive-concurrency.mjs';
import {
  v3IdentityDecisionSchema, v3EpisodeResultSchema, v3RecallAuditDecisionSchema, v3VisualDecisionSchema
} from './asset-v3-contracts.mjs';
import { v3EpisodeFactsPrompt, v3IdentityPrompt, v3RecallAuditPrompt, v3VisualPrompt } from './asset-v3-prompt.mjs';
import { readAssetV3IdentityInput, readAssetV3RecallAuditInput, readAssetV3VisualInput } from './asset-v3-inputs.mjs';
import { readEpisodeCandidateInput } from './coreference-inputs.mjs';
import { parseAgentJson, validateSchemaValue } from './result-validation.mjs';
import { verifyV3SoftwareSkills } from './software-skill-integrity.mjs';
import { workerError } from './worker-errors.mjs';

const poolOptions = ({ concurrency, signal, emitProgress, phase }) => ({
  maxConcurrency: concurrency,
  initialConcurrency: concurrency,
  retryLimit: 3,
  signal,
  onConcurrencyChange: ({ concurrency: current, reason }) => emitProgress(
    reason === 'rate-limit'
      ? `${phase}遇到速率限制，自动降为 ${current} 路并发`
      : `${phase}连续成功，恢复为 ${current} 路并发`
  ),
  onRetry: ({ attempt }) => emitProgress(`${phase}正在有界重试（${attempt}/3）`)
});

const receipt = (text, schema, label) => {
  const value = parseAgentJson(text, label);
  validateSchemaValue(value, schema);
  return value;
};

/**
 * V3 deliberately has no old bridge / case / residual round dependency.
 * It can be attached to the public action only after the benchmark gate, but
 * is fully executable from the same SDK runner and main application branch.
 */
export async function runScreenplayAnalysisV3Action({
  projectRoot, softwareSkills, progress, runId, concurrency, createSdk, runThread,
  runAssetV3Script, signal, resetIdleTimer, emitProgress,
  readEpisodeInput = readEpisodeCandidateInput,
  readIdentityInput = readAssetV3IdentityInput,
  readRecallAuditInput = readAssetV3RecallAuditInput,
  readVisualInput = readAssetV3VisualInput,
  verifySkills = verifyV3SoftwareSkills
}) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 12) {
    throw workerError('INVALID_WORKER_INPUT', 'V3 并发会话数无效');
  }
  if (typeof runAssetV3Script !== 'function') {
    throw workerError('INVALID_WORKER_INPUT', 'V3 本地流程脚本不可用');
  }
  const expectedEpisodes = progress.discoveredEpisodes;
  if (!Array.isArray(expectedEpisodes) || expectedEpisodes.length === 0) {
    throw workerError('ANALYSIS_INPUT_INVALID', 'V3 未读取到冻结集数');
  }
  const stageTimings = [];
  const timeStage = async (name, operation) => {
    const startedAt = Date.now();
    emitProgress(`V3 阶段开始：${name}`);
    try {
      return await operation();
    } finally {
      const elapsedMs = Date.now() - startedAt;
      stageTimings.push(Object.freeze({ name, elapsedMs }));
      emitProgress(`V3 阶段完成：${name}，耗时 ${(elapsedMs / 1000).toFixed(1)} 秒`);
    }
  };
  await timeStage('初始化与回滚节点', () => runAssetV3Script({
    projectRoot, command: 'init', runId, payload: { expectedEpisodes }, signal,
    onActivity: resetIdleTimer
  }));
  const before = await runAssetV3Script({
    projectRoot, command: 'status', runId, signal, onActivity: resetIdleTimer
  });
  const completed = new Set(before.completedEpisodes);
  let sdk = null;
  const ensureSdk = async () => {
    sdk ??= await createSdk();
    return sdk;
  };
  const episodes = expectedEpisodes.filter((episode) => !completed.has(episode));
  emitProgress(`V3 单集事实提取：已完成 ${completed.size}/${expectedEpisodes.length} 集，${episodes.length} 集待处理，最大 ${concurrency} 路并发`);
  await timeStage('单集事实提取', () => runAdaptivePool(episodes, async (episode) => {
    resetIdleTimer();
    const input = await readEpisodeInput(projectRoot, episode);
    const schema = v3EpisodeResultSchema({ episode, blockIds: input.blockIds });
    let validationFailure = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const retrySuffix = validationFailure
        ? `\n上次回执无效：${String(validationFailure.message ?? validationFailure).slice(0, 400)}` : '';
      const message = await runThread({
        codex: await ensureSdk(), prompt: v3EpisodeFactsPrompt({ rawEpisode: input.raw }) + retrySuffix,
        outputSchema: schema, sandboxMode: 'read-only', strictCoreference: true,
        workingDirectory: softwareSkills.skillsRoot,
        strictSkillReadPath: softwareSkills.episodeAssetSkillPath,
        strictSkillReferencePaths: softwareSkills.episodeAssetReferencePaths,
        strictSkillLabel: '单集资产分析', strictSkillErrorPrefix: 'EPISODE_SKILL'
      });
      try {
        const value = receipt(message, schema, `第 ${episode} 集 V3 事实提取`);
        await verifySkills(softwareSkills);
        await runAssetV3Script({
          projectRoot, command: 'ingest', runId, payload: value.analysis, signal,
          onActivity: resetIdleTimer
        });
        completed.add(episode);
        break;
      } catch (error) {
        if (attempt === 2 || error?.code !== 'INVALID_AGENT_RESULT') throw error;
        validationFailure = error;
      }
    }
    emitProgress(`第 ${episode} 集 V3 事实已保存（${completed.size}/${expectedEpisodes.length}）`);
    return episode;
  }, poolOptions({ concurrency, signal, emitProgress, phase: 'V3 单集事实提取' })));

  const sealed = await timeStage('封账与候选家族', () => runAssetV3Script({
    projectRoot, command: 'seal', runId, signal, onActivity: resetIdleTimer
  }));
  emitProgress(`V3 封账完成：${sealed.familyCount} 个候选家族，${sealed.recallAuditCount} 个无锚点主体进入召回审计`);
  const auditPreparation = await timeStage('召回审计包生成', () => runAssetV3Script({
    projectRoot, command: 'prepare-recall-audit', runId, signal, onActivity: resetIdleTimer
  }));
  const auditIds = auditPreparation.auditIds;
  if (!Array.isArray(auditIds)) throw workerError('ASSET_V3_PIPELINE_FAILED', 'V3 召回审计输入回执无效');
  emitProgress(`V3 召回审计：${auditIds.length} 包待处理，${auditPreparation.reusedAuditCount ?? 0} 包有效回执已复用`);
  await timeStage('跨集召回审计', () => runAdaptivePool(auditIds, async (auditId) => {
    const packageInput = await readRecallAuditInput(projectRoot, runId, auditId);
    const schema = v3RecallAuditDecisionSchema(packageInput);
    let validationFailure = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const message = await runThread({
        codex: await ensureSdk(), prompt: v3RecallAuditPrompt(packageInput, validationFailure), outputSchema: schema,
        sandboxMode: 'read-only', strictCoreference: true, workingDirectory: softwareSkills.skillsRoot
      });
      try {
        const decision = receipt(message, schema, `V3 召回审计 ${auditId}`);
        await runAssetV3Script({ projectRoot, command: 'write-recall-audit', runId, identifier: auditId, payload: decision, signal, onActivity: resetIdleTimer });
        break;
      } catch (error) {
        if (attempt === 2 || error?.code !== 'INVALID_AGENT_RESULT') throw error;
        validationFailure = error;
      }
    }
    return auditId;
  }, poolOptions({ concurrency, signal, emitProgress, phase: 'V3 跨集召回审计' })));
  const auditApplied = await timeStage('召回审计应用', () => runAssetV3Script({
    projectRoot, command: 'apply-recall-audit', runId, signal, onActivity: resetIdleTimer
  }));
  emitProgress(`V3 召回审计完成：${auditPreparation.totalAuditCount ?? auditIds.length} 个审计包，合并 ${auditApplied.mergedFamilyCount} 个候选家族`);
  const identityPreparation = await timeStage('身份分区包生成', () => runAssetV3Script({
    projectRoot, command: 'prepare-identity', runId, signal, onActivity: resetIdleTimer
  }));
  const familyIds = identityPreparation.familyIds;
  if (!Array.isArray(familyIds)) throw workerError('ASSET_V3_PIPELINE_FAILED', 'V3 身份输入回执无效');
  emitProgress(`V3 身份分区：${familyIds.length} 包待处理，${identityPreparation.reusedFamilyCount ?? 0} 包有效回执已复用`);
  await timeStage('跨集身份分区', () => runAdaptivePool(familyIds, async (familyId) => {
    const packageInput = await readIdentityInput(projectRoot, runId, familyId);
    const schema = v3IdentityDecisionSchema(packageInput);
    let validationFailure = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const message = await runThread({
        codex: await ensureSdk(), prompt: v3IdentityPrompt(packageInput, validationFailure), outputSchema: schema,
        sandboxMode: 'read-only', strictCoreference: true, workingDirectory: softwareSkills.skillsRoot
      });
      try {
        const decision = receipt(message, schema, `V3 身份家族 ${familyId}`);
        await runAssetV3Script({ projectRoot, command: 'write-identity', runId, identifier: familyId, payload: decision, signal, onActivity: resetIdleTimer });
        break;
      } catch (error) {
        if (attempt === 2 || error?.code !== 'INVALID_AGENT_RESULT') throw error;
        validationFailure = error;
      }
    }
    return familyId;
  }, poolOptions({ concurrency, signal, emitProgress, phase: 'V3 跨集身份分区' })));

  const entityReceipt = await timeStage('实体化', () => runAssetV3Script({ projectRoot, command: 'entities', runId, signal, onActivity: resetIdleTimer }));
  const visualPreparation = await timeStage('视觉形态包生成', () => runAssetV3Script({ projectRoot, command: 'prepare-visual', runId, signal, onActivity: resetIdleTimer }));
  const entityIds = visualPreparation.agentEntityIds;
  if (!Array.isArray(entityIds)) throw workerError('ASSET_V3_PIPELINE_FAILED', 'V3 视觉输入回执无效');
  emitProgress(`V3 视觉分区：${entityIds.length} 包待处理，${visualPreparation.reusedAgentEntityCount ?? 0} 包有效回执已复用`);
  await timeStage('视觉形态分区', () => runAdaptivePool(entityIds, async (entityId) => {
    const packageInput = await readVisualInput(projectRoot, runId, entityId);
    const schema = v3VisualDecisionSchema(packageInput);
    let validationFailure = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const message = await runThread({
        codex: await ensureSdk(), prompt: v3VisualPrompt(packageInput, validationFailure), outputSchema: schema,
        sandboxMode: 'read-only', strictCoreference: true, workingDirectory: softwareSkills.skillsRoot
      });
      try {
        const decision = receipt(message, schema, `V3 实体形态 ${entityId}`);
        await runAssetV3Script({ projectRoot, command: 'write-visual', runId, identifier: entityId, payload: decision, signal, onActivity: resetIdleTimer });
        break;
      } catch (error) {
        if (attempt === 2 || error?.code !== 'INVALID_AGENT_RESULT') throw error;
        validationFailure = error;
      }
    }
    return entityId;
  }, poolOptions({ concurrency, signal, emitProgress, phase: 'V3 视觉形态分区' })));
  const projection = await timeStage('影子投影', () => runAssetV3Script({ projectRoot, command: 'project', runId, signal, onActivity: resetIdleTimer }));
  return Object.freeze({
    completed: true, action: 'analyze-screenplay-v3', processedCount: episodes.length,
    summary: `V3 已完成 ${expectedEpisodes.length} 集事实、${identityPreparation.totalFamilyCount ?? familyIds.length} 个身份家族、${entityReceipt.entityCount} 个实体和 ${projection.assetCount} 个影子资产`,
    metrics: Object.freeze({
      runId, familyCount: identityPreparation.totalFamilyCount ?? familyIds.length,
      recallAuditCount: auditPreparation.totalAuditCount ?? auditIds.length,
      entityCount: entityReceipt.entityCount,
      visualAgentEntityCount: visualPreparation.totalAgentEntityCount ?? entityIds.length,
      reusedIdentityReceiptCount: identityPreparation.reusedFamilyCount ?? 0,
      reusedVisualReceiptCount: visualPreparation.reusedAgentEntityCount ?? 0,
      assetCount: projection.assetCount, concurrency,
      stageTimings: Object.freeze(stageTimings)
    })
  });
}
