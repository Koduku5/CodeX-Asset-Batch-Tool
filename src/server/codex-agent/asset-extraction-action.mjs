import { performance } from 'node:perf_hooks';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { runAdaptivePool } from './adaptive-concurrency.mjs';
import {
  assetEnginePolicy,
  DEFAULT_ASSET_ENGINE_VERSION
} from './asset-engine-version.mjs';
import { parseAgentJson } from './result-validation.mjs';
import { classifyRuntimeError } from './worker-runtime.mjs';
import {
  MAX_RECEIPT_REPAIRS,
  USAGE_FIELDS,
  addAttemptPromptBytes,
  addAttemptUsage,
  createAttemptTelemetry,
  finalTiming,
  matchesRepairableReceiptError,
  newAttempt,
  nextRepairAttempt,
  receiptRepairPrompt
} from './receipt-repair.mjs';
import { verifyAssetEngineSoftwareSkills } from './software-skill-integrity.mjs';
import { workerError } from './worker-errors.mjs';


const poolOptions = ({
  concurrency, adaptiveState, signal, emitProgress, phase, recordRetry = null
}) => ({
  maxConcurrency: concurrency,
  initialConcurrency: adaptiveState.current,
  retryLimit: 3,
  signal,
  onConcurrencyChange: ({ concurrency: current, reason }) => {
    adaptiveState.current = current;
    emitProgress(reason === 'recovery'
      ? `${phase}连续成功，恢复为 ${current} 路并发`
      : `${phase}${reason === 'runtime-startup' ? '遇到 Codex 临时启动故障' : '遇到速率限制'}，自动降为 ${current} 路并发`);
  },
  onRetry: (event) => {
    recordRetry?.(event);
    emitProgress(`${phase}${event.reason === 'runtime-startup'
      ? 'Codex 临时启动故障自动重试'
      : '网络或限流重试'}（${event.attempt}/3）`);
  }
});

const DEFAULT_AGENT_ITEM_TIMEOUT_MS = 10 * 60 * 1000;
const SHA256 = /^[a-f0-9]{64}$/u;
const ATTEMPT_GROUP = /^[A-Za-z0-9:_-]{1,128}$/u;

const validateAttempt = (value, label) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join('|') !== [
      'attemptGroupId', 'parentPayloadSha256', 'payloadSha256', 'repairOrdinal'
    ].join('|')
    || typeof value.attemptGroupId !== 'string'
    || !ATTEMPT_GROUP.test(value.attemptGroupId)
    || !Number.isInteger(value.repairOrdinal)
    || value.repairOrdinal < 0 || value.repairOrdinal > MAX_RECEIPT_REPAIRS
    || typeof value.payloadSha256 !== 'string' || !SHA256.test(value.payloadSha256)
    || (value.repairOrdinal === 0 && value.parentPayloadSha256 !== null)
    || (value.repairOrdinal > 0 && (typeof value.parentPayloadSha256 !== 'string'
      || !SHA256.test(value.parentPayloadSha256)))) {
    throw workerError('ANALYSIS_PIPELINE_FAILED', `${label}尝试账本无效`);
  }
};

const validateReceiptCandidate = (candidate, item, label, { rejected }) => {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)
    || Object.keys(candidate).sort().join('|') !== (rejected
      ? 'attempt|error|inputSha256|receipt|timing'
      : 'attempt|inputSha256|receipt|timing')
    || candidate.inputSha256 !== item.inputSha256
    || !candidate.receipt || typeof candidate.receipt !== 'object'
    || Array.isArray(candidate.receipt)
    || !candidate.timing || typeof candidate.timing !== 'object'
    || Array.isArray(candidate.timing)) {
    throw workerError('ANALYSIS_PIPELINE_FAILED', `${label}持久回执描述无效`);
  }
  validateAttempt(candidate.attempt, label);
  if (rejected && (!candidate.error || typeof candidate.error !== 'object'
    || Object.keys(candidate.error).sort().join('|') !== 'message|path|reasonCode'
    || typeof candidate.error.reasonCode !== 'string' || !candidate.error.reasonCode
    || typeof candidate.error.path !== 'string' || !candidate.error.path
    || typeof candidate.error.message !== 'string' || !candidate.error.message)) {
    throw workerError('ANALYSIS_PIPELINE_FAILED', `${label}拒绝诊断无效`);
  }
};

const validateDescriptors = (value, stage) => {
  if (!value || value.stage !== stage || !Array.isArray(value.items)) {
    throw workerError('ANALYSIS_PIPELINE_FAILED', `${stage} 阶段清单无效`);
  }
  const ids = new Set();
  for (const item of value.items) {
    if (!item || typeof item.itemId !== 'string' || !item.itemId
      || typeof item.inputSha256 !== 'string' || !SHA256.test(item.inputSha256)
      || !['PENDING', 'COMMITTED', 'AUTO'].includes(item.status)
      || ids.has(item.itemId)) {
      throw workerError('ANALYSIS_PIPELINE_FAILED', `${stage} 阶段项目描述无效`);
    }
    if (item.cachedReceipt !== undefined && item.repairCandidate !== undefined) {
      throw workerError('ANALYSIS_PIPELINE_FAILED', `${stage} 阶段回执状态冲突`);
    }
    if ((item.cachedReceipt !== undefined || item.repairCandidate !== undefined)
      && item.status !== 'PENDING') {
      throw workerError('ANALYSIS_PIPELINE_FAILED', `${stage} 阶段回执状态无效`);
    }
    if (item.cachedReceipt !== undefined) {
      validateReceiptCandidate(item.cachedReceipt, item, `${stage} 阶段`, { rejected: false });
    }
    if (item.repairCandidate !== undefined) {
      validateReceiptCandidate(item.repairCandidate, item, `${stage} 阶段`, { rejected: true });
    }
    ids.add(item.itemId);
  }
  return value.items;
};

export async function runAssetExtractionAction({
  projectRoot,
  softwareSkills,
  concurrency,
  codex,
  createSdk,
  runThread,
  runAssetEngine,
  signal,
  resetIdleTimer,
  emitProgress,
  verifySkills = verifyAssetEngineSoftwareSkills,
  agentItemTimeoutMs = DEFAULT_AGENT_ITEM_TIMEOUT_MS,
  cacheFirstPrompt = false,
  assetEngineVersion = DEFAULT_ASSET_ENGINE_VERSION,
  identityRuntimeFingerprint = { model: 'unspecified', reasoningEffort: 'unspecified' }
}) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 12) {
    throw workerError('INVALID_WORKER_INPUT', '并发会话数无效');
  }
  if (typeof runAssetEngine !== 'function') {
    throw workerError('INVALID_WORKER_INPUT', '新资产引擎本地桥接不可用');
  }
  if (!Number.isInteger(agentItemTimeoutMs) || agentItemTimeoutMs < 10
    || agentItemTimeoutMs > 60 * 60 * 1000) {
    throw workerError('INVALID_WORKER_INPUT', '单个资产 Agent 超时配置无效');
  }
  if (typeof cacheFirstPrompt !== 'boolean') {
    throw workerError('INVALID_WORKER_INPUT', '资产 Prompt 缓存 shadow 开关无效');
  }
  if (!identityRuntimeFingerprint || typeof identityRuntimeFingerprint !== 'object'
    || Array.isArray(identityRuntimeFingerprint)
    || Object.keys(identityRuntimeFingerprint).sort().join('|') !== 'model|reasoningEffort'
    || typeof identityRuntimeFingerprint.model !== 'string' || !identityRuntimeFingerprint.model
    || typeof identityRuntimeFingerprint.reasoningEffort !== 'string'
    || !identityRuntimeFingerprint.reasoningEffort) {
    throw workerError('INVALID_WORKER_INPUT', 'Identity 模型/推理强度指纹无效');
  }
  let enginePolicy;
  try {
    enginePolicy = assetEnginePolicy(assetEngineVersion);
  } catch (error) {
    throw workerError('INVALID_WORKER_INPUT', '资产引擎版本开关无效', error);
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
  const callEngine = async (command, stage = null, itemId = null, payload = null) => {
    return runAssetEngine({
      projectRoot,
      command,
      stage,
      itemId,
      skillsRoot: softwareSkills.skillsRoot,
      payload,
      assetEngineVersion: enginePolicy.version,
      signal,
      onActivity: resetIdleTimer
    });
  };
  const barrier = (stage) => serializeMutation(() => callEngine('barrier', stage));
  const adaptiveState = { current: concurrency };
  let agentItemCount = 0;

  const runBoundedThread = async (options, label) => {
    const controller = new AbortController();
    const timeoutError = workerError(
      'CODEX_AGENT_TIMEOUT',
      `${label} 单次 Agent 超过 ${Math.ceil(agentItemTimeoutMs / 1000)} 秒，已中止；已提交进度保留`
    );
    const forwardAbort = () => controller.abort(signal?.reason);
    if (signal?.aborted) forwardAbort();
    else signal?.addEventListener('abort', forwardAbort, { once: true });
    const timer = setTimeout(() => controller.abort(timeoutError), agentItemTimeoutMs);
    timer.unref?.();
    try {
      return await runThread({ ...options, signal: controller.signal });
    } catch (error) {
      if (controller.signal.aborted && !signal?.aborted) {
        emitProgress(timeoutError.message);
        throw timeoutError;
      }
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', forwardAbort);
    }
  };

  const runPendingItems = async (stage, descriptorReceipt, phase) => {
    const descriptors = validateDescriptors(descriptorReceipt, stage);
    const pending = descriptors.filter((item) => item.status === 'PENDING');
    const replayableCount = pending.filter((item) => item.cachedReceipt).length;
    const repairCount = pending.filter((item) => item.repairCandidate).length;
    const freshCount = pending.length - replayableCount - repairCount;
    emitProgress(`${phase}：${descriptors.length} 个组件，${freshCount} 个需要 Agent，${replayableCount} 个持久回执待本地校验，${repairCount} 个拒绝回执待定向修复，最大 ${concurrency} 路并发`);

    // Inputs are returned by one stage-level engine call. Do not open DuckDB
    // again per item: on Windows even a just-closed prepare process can briefly
    // retain the file handle needed by the resident Resolver writer.
    const telemetryByItem = new Map();
    const recordItemRetry = (itemId, reason) => {
      const telemetry = telemetryByItem.get(itemId);
      if (!telemetry) return;
      telemetry.retryReasons.push(
        typeof reason === 'string' && /^[A-Z][A-Z0-9_:-]{0,63}$/u.test(reason)
        ? reason
        : 'CODEX_RETRY'
      );
    };
    const stageSkillReferences = stage === 'observation' || stage === 'exclusion'
      ? (softwareSkills.episodeAssetObservationReferencePaths
        ?? softwareSkills.episodeAssetReferencePaths)
      : stage === 'production'
        ? (softwareSkills.episodeAssetProductionReferencePaths ?? [])
        : [];
    for (const descriptor of pending) {
      resetIdleTimer();
      if (typeof descriptor.prompt !== 'string' || !descriptor.prompt
        || !descriptor.outputSchema || typeof descriptor.outputSchema !== 'object'
        || !descriptor.sdkOutputSchema || typeof descriptor.sdkOutputSchema !== 'object') {
        throw workerError('ANALYSIS_PIPELINE_FAILED', `${phase} ${descriptor.itemId} 输入无效`);
      }
      const persistedTiming = descriptor.cachedReceipt?.timing
        ?? descriptor.repairCandidate?.timing
        ?? null;
      telemetryByItem.set(descriptor.itemId, createAttemptTelemetry(persistedTiming));
    }

    const runAgentAttempt = async (descriptor, prompt) => {
      const telemetry = telemetryByItem.get(descriptor.itemId);
      const attemptStarted = performance.now();
      let usage = Object.fromEntries(USAGE_FIELDS.map((key) => [key, null]));
      let message;
      try {
        message = await runBoundedThread({
          codex: await ensureSdk(),
          prompt,
          outputSchema: descriptor.outputSchema,
          sdkOutputSchema: descriptor.sdkOutputSchema,
          sandboxMode: 'read-only',
          strictAssetEngine: true,
          workingDirectory: softwareSkills.skillsRoot,
          strictSkillReadPath: softwareSkills.episodeAssetSkillPath,
          strictSkillReferencePaths: stageSkillReferences,
          strictSkillLabel: '单集资产分析 Observation 规则',
          strictSkillErrorPrefix: 'EPISODE_ASSET_SKILL',
          cacheFirstPrompt,
          onRetry(value) {
            recordItemRetry(descriptor.itemId, value?.reason ?? 'CODEX_STREAM_ERROR');
          },
          onUsage(value) {
            if (!value || typeof value !== 'object') return;
            usage = Object.fromEntries(USAGE_FIELDS.map((key) => [
              key,
              Number.isSafeInteger(value[key]) && value[key] >= 0 ? value[key] : null
            ]));
          },
          onInput(value) {
            addAttemptPromptBytes(telemetry, value);
            emitProgress(
              `${phase} ${descriptor.itemId} 输入容量：动态 ${(value.dynamicPromptUtf8Bytes / 1024).toFixed(1)} KiB，完整 ${(value.effectivePromptUtf8Bytes / 1024).toFixed(1)} KiB`
            );
          }
        }, `${phase} ${descriptor.itemId}`);
      } catch (error) {
        const classified = classifyRuntimeError(error);
        const code = typeof classified?.code === 'string' && classified.code
          ? classified.code
          : 'CODEX_AGENT_FAILED';
        throw workerError(
          code,
          `${phase} ${descriptor.itemId} 执行失败：${classified instanceof Error ? classified.message : String(classified)}`,
          classified
        );
      } finally {
        telemetry.agentSeconds += Math.max(0, (performance.now() - attemptStarted) / 1000);
        addAttemptUsage(telemetry, usage);
      }
      return parseAgentJson(message, `${phase} ${descriptor.itemId}`);
    };

    const commitAttempt = async (descriptor, receipt, attempt, timing = null) => {
      const telemetry = telemetryByItem.get(descriptor.itemId);
      await verifySkills(softwareSkills);
      return serializeMutation(() => callEngine('commit', stage, descriptor.itemId, {
        inputSha256: descriptor.inputSha256,
        receipt,
        timing: timing ?? finalTiming(telemetry, { cacheFirstPrompt }),
        attempt: {
          attemptGroupId: attempt.attemptGroupId,
          repairOrdinal: attempt.repairOrdinal,
          parentPayloadSha256: attempt.parentPayloadSha256
        }
      }));
    };

    const repairDetailsFromCandidate = (descriptor) => ({
      stage,
      itemId: descriptor.itemId,
      inputSha256: descriptor.inputSha256,
      payloadSha256: descriptor.repairCandidate.attempt.payloadSha256,
      reasonCode: descriptor.repairCandidate.error.reasonCode,
      path: descriptor.repairCandidate.error.path,
      message: descriptor.repairCandidate.error.message,
      subjectKey: null,
      repairable: true
    });

    const finalReceiptError = (descriptor, details, cause) => workerError(
      'INVALID_AGENT_RESULT',
      `${phase} ${descriptor.itemId} 校验失败：${details.message}；已自动修复 ${MAX_RECEIPT_REPAIRS} 次`,
      cause
    );

    await runAdaptivePool(pending, async (descriptor) => {
      resetIdleTimer();
      let receipt;
      let attempt;
      let pendingRepairDetails = null;
      let restored = false;
      if (descriptor.cachedReceipt) {
        receipt = descriptor.cachedReceipt.receipt;
        attempt = descriptor.cachedReceipt.attempt;
        restored = true;
      } else if (descriptor.repairCandidate) {
        receipt = descriptor.repairCandidate.receipt;
        attempt = descriptor.repairCandidate.attempt;
        pendingRepairDetails = repairDetailsFromCandidate(descriptor);
      } else {
        attempt = newAttempt();
        receipt = await runAgentAttempt(descriptor, descriptor.prompt);
      }

      while (true) {
        if (pendingRepairDetails) {
          if (attempt.repairOrdinal >= MAX_RECEIPT_REPAIRS) {
            throw finalReceiptError(descriptor, pendingRepairDetails);
          }
          const repairOrdinal = attempt.repairOrdinal + 1;
          recordItemRetry(
            descriptor.itemId,
            `INVALID_AGENT_RECEIPT:${pendingRepairDetails.reasonCode}`
          );
          emitProgress(`正在修复 ${phase} ${descriptor.itemId}（${repairOrdinal}/${MAX_RECEIPT_REPAIRS}）：${pendingRepairDetails.path}`);
          const invalidReceipt = receipt;
          attempt = nextRepairAttempt(attempt, pendingRepairDetails.payloadSha256);
          receipt = await runAgentAttempt(descriptor, receiptRepairPrompt({
            originalPrompt: descriptor.prompt,
            invalidReceipt,
            details: pendingRepairDetails
          }));
          pendingRepairDetails = null;
        }
        try {
          await commitAttempt(
            descriptor,
            receipt,
            attempt,
            restored && attempt.repairOrdinal === 0
              ? descriptor.cachedReceipt.timing
              : null
          );
          if (attempt.repairOrdinal > 0 || !restored) agentItemCount += 1;
          emitProgress(restored && attempt.repairOrdinal === 0
            ? `${phase} ${descriptor.itemId} 已从持久回执严格校验并提交（未调用 Agent）`
            : `${phase} ${descriptor.itemId} 已严格校验并提交`);
          break;
        } catch (error) {
          if (!matchesRepairableReceiptError(error, descriptor, stage)) throw error;
          pendingRepairDetails = error.receiptError;
          if (attempt.repairOrdinal >= MAX_RECEIPT_REPAIRS) {
            throw finalReceiptError(descriptor, pendingRepairDetails, error);
          }
        }
      }
      return descriptor.itemId;
    }, poolOptions({
      concurrency,
      adaptiveState,
      signal,
      emitProgress,
      phase,
      recordRetry: ({ item, error, reason: retryReason }) => {
        const reason = retryReason === 'runtime-startup'
          ? 'CODEX_RUNTIME_STARTUP_TRANSIENT'
          : typeof error?.code === 'string' && error.code
          ? error.code
          : 'CODEX_RATE_LIMITED';
        recordItemRetry(item.itemId, reason);
      }
    }));
  };

  let pipelineError = null;
  try {
    const observationList = await callEngine('inputs', 'observation');
    await runPendingItems('observation', observationList, 'Observation');
    await barrier('observation');

    emitProgress('Observation 已入库；正在本地执行排除反审计与增量 pair 封账');
    await serializeMutation(() => callEngine('advance', 'exclusion'));
    await barrier('exclusion');

    await serializeMutation(() => callEngine(
      'advance', 'identity', null, identityRuntimeFingerprint
    ));
    for (let identityWave = 0; identityWave < 2; identityWave += 1) {
      const identity = await callEngine('inputs', 'identity');
      const pendingIdentity = validateDescriptors(identity, 'identity')
        .some((item) => item.status === 'PENDING');
      if (!pendingIdentity) break;
      await runPendingItems(
        'identity',
        identity,
        identityWave === 0 ? '跨集身份 pair 定向裁决' : '跨集身份 pair 定向补证'
      );
    }
    const identityAfterExpansion = await callEngine('inputs', 'identity');
    if (validateDescriptors(identityAfterExpansion, 'identity')
      .some((item) => item.status === 'PENDING')) {
      throw workerError('ANALYSIS_PIPELINE_FAILED', 'Identity 定向补证超过一次，已停止自动重试');
    }
    await barrier('identity');
    emitProgress('身份灰区回执齐备；正在用本地硬约束与 CP-SAT 统一分区');
    await serializeMutation(() => callEngine('materialize', 'identity'));

    emitProgress('正在本地执行实体内视觉形态状态机');
    await serializeMutation(() => callEngine('advance', 'visual'));
    await barrier('visual');
    await serializeMutation(() => callEngine('materialize', 'visual'));

    for (const stage of ['narrative', 'narrative_context']) {
      emitProgress(stage === 'narrative' ? '正在按实体分页评估剧情重要性' : '正在补读重要性上下文');
      await serializeMutation(() => callEngine('advance', stage));
      const inputs = await callEngine('inputs', stage);
      for (const item of inputs.items) {
        if (item.status !== 'PENDING') continue;
        try {
          if (item.inputOversized) throw new Error('重要性材料超过输入上限，未截断原文');
          await runPendingItems(stage, { ...inputs, items: [item] }, '剧情重要性');
        } catch (error) {
          if (signal?.aborted || error?.outcomeUnknown) throw error;
          // Failure is a durable unknown assessment, never a fabricated general rating.
          if (!item.fallbackReceipt) throw error;
          const receipt = structuredClone(item.fallbackReceipt);
          receipt.assessments.forEach((assessment) => { assessment.reason = String(error.message).slice(0, 2000); });
          await serializeMutation(() => callEngine('commit', stage, item.itemId, {
            inputSha256: item.inputSha256, receipt,
          }));
          emitProgress(`剧情重要性 ${item.itemId} 未完成，已保留失败状态`);
        }
      }
      await barrier(stage);
    }
    await serializeMutation(() => callEngine('materialize', 'narrative'));

    emitProgress('正在本地执行制作资格与五路互斥路由');
    await serializeMutation(() => callEngine('advance', 'production'));
    await barrier('production');
    await serializeMutation(() => callEngine('materialize', 'production'));

    const metadata = await readFile(join(projectRoot, '.ka', 'project.json'), 'utf8')
      .then(JSON.parse).catch((error) => { if (error.code === 'ENOENT') return {}; throw error; });
    if (metadata.seriesAssets?.enabled) {
      emitProgress('正在判断跨季身份、默认形态及复用造型');
      await serializeMutation(() => callEngine('advance', 'series'));
      await runPendingItems('series', await callEngine('inputs', 'series'), '跨季资产判断');
      await barrier('series');
      await serializeMutation(() => callEngine('materialize', 'series'));
    }

    emitProgress('实体、形态和制作分区完成；正在生成组件级待确认并发布兼容累计 JSON');
    await verifySkills(softwareSkills);
    const publication = await serializeMutation(() => callEngine(
      'publish', null, null, enginePolicy.shadow ? { mode: 'shadow' } : null
    ));
    const result = {
      completed: true,
      action: 'analyze-screenplay',
      summary: `${publication.status === 'WAITING_FOR_REVIEW' ? '自动分析完成，等待人工审核' : enginePolicy.shadow ? 'V5 Shadow 候选完成（未正式发布）' : '新引擎完成'}：${publication.episodes} 集，${Object.values(publication.assets ?? {}).reduce((sum, value) => sum + value, 0)} 个制作资产，${publication.pending ?? 0} 个待确认决策`,
      processedCount: agentItemCount,
      runId: publication.runId,
      assets: publication.assets,
      pendingReviewCases: publication.pending ?? 0,
      workflowStatus: publication.status ?? ((publication.pending ?? 0) > 0
        ? 'WAITING_FOR_REVIEW' : 'COMPLETED'),
      qualityFlags: Array.isArray(publication.qualityFlags) ? publication.qualityFlags : [],
      reviewBudget: publication.review ?? null,
      assetEngineVersion: enginePolicy.version,
      observationInputViewVersion: 6,
      observationWireVersion: 3,
      clauseEvidenceVersion: 2,
      semanticSchemaVersion: 1,
      semanticResolverVersion: 1
    };
    if (enginePolicy.shadow) {
      result.shadow = true;
    }
    return Object.freeze(result);
  } catch (error) {
    pipelineError = error;
    throw error;
  } finally {
    try {
      if (signal?.aborted) {
        try {
          await callEngine('cancel');
        } catch {
          // An abort may already have closed the process-level pipe. The
          // shutdown path below still clears the resident session registry.
        }
      }
      await callEngine('shutdown');
    } catch (error) {
      // Preserve the stage/validation error that caused teardown. A clean
      // pipeline still fails closed if its resident writer cannot shut down.
      if (!pipelineError) throw error;
    }
  }
}
