import { performance } from 'node:perf_hooks';

import { runAdaptivePool } from './adaptive-concurrency.mjs';
import { parseAgentJson } from './result-validation.mjs';
import { verifyAssetEngineSoftwareSkills } from './software-skill-integrity.mjs';
import { workerError } from './worker-errors.mjs';


const poolOptions = ({ concurrency, adaptiveState, signal, emitProgress, phase }) => ({
  maxConcurrency: concurrency,
  initialConcurrency: adaptiveState.current,
  retryLimit: 3,
  signal,
  onConcurrencyChange: ({ concurrency: current, reason }) => {
    adaptiveState.current = current;
    emitProgress(reason === 'rate-limit'
      ? `${phase}遇到速率限制，自动降为 ${current} 路并发`
      : `${phase}连续成功，恢复为 ${current} 路并发`);
  },
  onRetry: ({ attempt }) => emitProgress(`${phase}网络或限流重试（${attempt}/3）`)
});

const DEFAULT_AGENT_ITEM_TIMEOUT_MS = 10 * 60 * 1000;

const validateDescriptors = (value, stage) => {
  if (!value || value.stage !== stage || !Array.isArray(value.items)) {
    throw workerError('ANALYSIS_PIPELINE_FAILED', `${stage} 阶段清单无效`);
  }
  const ids = new Set();
  for (const item of value.items) {
    if (!item || typeof item.itemId !== 'string' || !item.itemId
      || typeof item.inputSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(item.inputSha256)
      || !['PENDING', 'COMMITTED', 'AUTO'].includes(item.status)
      || ids.has(item.itemId)) {
      throw workerError('ANALYSIS_PIPELINE_FAILED', `${stage} 阶段项目描述无效`);
    }
    if (item.cachedReceipt !== undefined) {
      const cached = item.cachedReceipt;
      if (item.status !== 'PENDING' || !cached || typeof cached !== 'object'
        || cached.inputSha256 !== item.inputSha256
        || !cached.receipt || typeof cached.receipt !== 'object' || Array.isArray(cached.receipt)
        || !cached.timing || typeof cached.timing !== 'object' || Array.isArray(cached.timing)) {
        throw workerError('ANALYSIS_PIPELINE_FAILED', `${stage} 阶段持久回执描述无效`);
      }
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
  agentItemTimeoutMs = DEFAULT_AGENT_ITEM_TIMEOUT_MS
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
  const callEngine = (command, stage = null, itemId = null, payload = null) => (
    runAssetEngine({
      projectRoot,
      command,
      stage,
      itemId,
      skillsRoot: softwareSkills.skillsRoot,
      payload,
      signal,
      onActivity: resetIdleTimer
    })
  );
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
    const replayable = pending.filter((item) => item.cachedReceipt);
    const agentPending = pending.filter((item) => !item.cachedReceipt);
    emitProgress(`${phase}：${descriptors.length} 个组件，${agentPending.length} 个需要 Agent，${replayable.length} 个持久回执本地重放，最大 ${concurrency} 路并发`);
    // A raw Agent response is durable before semantic validation. Replay an
    // exact input-bound response through the current validator and writer
    // before making any new SDK call. If it is still invalid, fail closed;
    // never hide a deterministic validation defect behind another model answer.
    for (const descriptor of replayable) {
      resetIdleTimer();
      await verifySkills(softwareSkills);
      await serializeMutation(() => callEngine(
        'commit', stage, descriptor.itemId, descriptor.cachedReceipt
      ));
      emitProgress(`${phase} ${descriptor.itemId} 已从持久回执严格校验并提交（未调用 Agent）`);
    }
    // Inputs are returned by one stage-level engine call. Do not open DuckDB
    // again per item: on Windows even a just-closed prepare process can briefly
    // retain the file handle needed by the next Python reader.
    const preparedInputs = new Map();
    const stageSkillReferences = stage === 'observation' || stage === 'exclusion'
      ? (softwareSkills.episodeAssetObservationReferencePaths
        ?? softwareSkills.episodeAssetReferencePaths)
      : stage === 'production'
        ? (softwareSkills.episodeAssetProductionReferencePaths ?? [])
        : [];
    for (const descriptor of agentPending) {
      resetIdleTimer();
      if (typeof descriptor.prompt !== 'string' || !descriptor.prompt
        || !descriptor.outputSchema || typeof descriptor.outputSchema !== 'object'
        || !descriptor.sdkOutputSchema || typeof descriptor.sdkOutputSchema !== 'object') {
        throw workerError('ANALYSIS_PIPELINE_FAILED', `${phase} ${descriptor.itemId} 输入无效`);
      }
      preparedInputs.set(descriptor.itemId, descriptor);
    }
    await runAdaptivePool(agentPending, async (descriptor) => {
      resetIdleTimer();
      const input = preparedInputs.get(descriptor.itemId);
      const started = performance.now();
      const startedAt = new Date().toISOString();
      const message = await runBoundedThread({
        codex: await ensureSdk(),
        prompt: input.prompt,
        outputSchema: input.outputSchema,
        sdkOutputSchema: input.sdkOutputSchema,
        sandboxMode: 'read-only',
        strictAssetEngine: true,
        workingDirectory: softwareSkills.skillsRoot,
        strictSkillReadPath: softwareSkills.episodeAssetSkillPath,
        strictSkillReferencePaths: stageSkillReferences,
        strictSkillLabel: '单集资产分析 Observation 规则',
        strictSkillErrorPrefix: 'EPISODE_ASSET_SKILL'
      }, `${phase} ${descriptor.itemId}`);
      const agentSeconds = Math.max(0, (performance.now() - started) / 1000);
      const finishedAt = new Date().toISOString();
      const receipt = parseAgentJson(message, `${phase} ${descriptor.itemId}`);
      await verifySkills(softwareSkills);
      await serializeMutation(() => callEngine('commit', stage, descriptor.itemId, {
        inputSha256: descriptor.inputSha256,
        receipt,
        timing: { startedAt, finishedAt, agentSeconds, retryCount: 0, retryReasons: [] }
      }));
      agentItemCount += 1;
      emitProgress(`${phase} ${descriptor.itemId} 已严格校验并提交`);
      return descriptor.itemId;
    }, poolOptions({ concurrency, adaptiveState, signal, emitProgress, phase }));
  };

  const observationList = await callEngine('inputs', 'observation');
  await runPendingItems('observation', observationList, 'Observation');

  emitProgress('Observation 已入库；正在本地执行排除反审计与增量 pair 封账');
  await serializeMutation(() => callEngine('advance', 'exclusion'));

  await serializeMutation(() => callEngine('advance', 'identity'));
  const identity = await callEngine('inputs', 'identity');
  await runPendingItems('identity', identity, '跨集身份灰区小组件消歧');
  emitProgress('身份灰区回执齐备；正在用本地硬约束与 CP-SAT 统一分区');
  await serializeMutation(() => callEngine('materialize', 'identity'));

  emitProgress('正在本地执行实体内视觉形态状态机');
  await serializeMutation(() => callEngine('advance', 'visual'));
  await serializeMutation(() => callEngine('materialize', 'visual'));

  emitProgress('正在本地执行制作资格与五路互斥路由');
  await serializeMutation(() => callEngine('advance', 'production'));
  await serializeMutation(() => callEngine('materialize', 'production'));

  emitProgress('实体、形态和制作分区完成；正在生成组件级待确认并发布兼容累计 JSON');
  await verifySkills(softwareSkills);
  const publication = await serializeMutation(() => callEngine('publish'));
  return Object.freeze({
    completed: true,
    action: 'analyze-screenplay',
    summary: `新引擎完成：${publication.episodes} 集，${Object.values(publication.assets ?? {}).reduce((sum, value) => sum + value, 0)} 个制作资产，${publication.pending ?? 0} 个待确认组件`,
    processedCount: agentItemCount,
    runId: publication.runId,
    assets: publication.assets,
    pendingReviewCases: publication.pending ?? 0
  });
}
