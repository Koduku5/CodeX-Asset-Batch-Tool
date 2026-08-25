import { randomUUID } from 'node:crypto';


export const MAX_RECEIPT_REPAIRS = 2;
export const USAGE_FIELDS = Object.freeze([
  'input_tokens', 'cached_input_tokens', 'cache_write_input_tokens',
  'output_tokens', 'reasoning_output_tokens'
]);

export const newAttempt = () => Object.freeze({
  attemptGroupId: randomUUID(),
  repairOrdinal: 0,
  parentPayloadSha256: null
});

export const nextRepairAttempt = (attempt, parentPayloadSha256) => Object.freeze({
  attemptGroupId: attempt.attemptGroupId,
  repairOrdinal: attempt.repairOrdinal + 1,
  parentPayloadSha256
});

export const matchesRepairableReceiptError = (error, descriptor, stage) => {
  const details = error?.receiptError;
  return Boolean(details?.repairable === true
    && details.stage === stage
    && details.itemId === descriptor.itemId
    && details.inputSha256 === descriptor.inputSha256);
};

export const receiptRepairPrompt = ({ originalPrompt, invalidReceipt, details }) => `${originalPrompt}

上一份完整 Wire 回执未通过本地权威校验。请重新核对原始剧本、Observation Skill 及 references，只返回一份完整替代 Wire，不要输出补丁、解释或 Markdown。

本地诊断：
- reasonCode: ${details.reasonCode}
- path: ${details.path}
- message: ${details.message}

修复约束：
- f/r/e/s 中引用的每个 new_ key 都必须先在本回执 o 中真实声明。
- 列入 x 的纯提及不能同时作为未声明的关系端点。
- 不得为了通过校验虚构主体、删除有效可见资产、改写证据或放宽规则。
- 由原文决定删除错误关系、改写为合法事实，或补充确实应存在的主体。

上一份无效 Wire：
${JSON.stringify(invalidReceipt)}`;

export const createAttemptTelemetry = (timing = null) => {
  const hasPriorTiming = Boolean(timing && typeof timing === 'object');
  const prior = hasPriorTiming ? timing : {};
  const telemetry = {
    startedAt: typeof prior.startedAt === 'string' ? prior.startedAt : new Date().toISOString(),
    agentSeconds: Number.isFinite(prior.agentSeconds) && prior.agentSeconds >= 0
      ? prior.agentSeconds
      : 0,
    retryReasons: Array.isArray(prior.retryReasons)
      ? prior.retryReasons.filter((value) => typeof value === 'string')
      : [],
    promptBytes: {
      dynamicTotal: Number.isSafeInteger(prior.promptBytes?.dynamicTotal)
        && prior.promptBytes.dynamicTotal >= 0 ? prior.promptBytes.dynamicTotal : 0,
      effectiveTotal: Number.isSafeInteger(prior.promptBytes?.effectiveTotal)
        && prior.promptBytes.effectiveTotal >= 0 ? prior.promptBytes.effectiveTotal : 0,
      maxEffective: Number.isSafeInteger(prior.promptBytes?.maxEffective)
        && prior.promptBytes.maxEffective >= 0 ? prior.promptBytes.maxEffective : 0,
      attemptCount: Number.isSafeInteger(prior.promptBytes?.attemptCount)
        && prior.promptBytes.attemptCount >= 0 ? prior.promptBytes.attemptCount : 0
    },
    usageTotals: Object.fromEntries(USAGE_FIELDS.map((key) => [key, 0])),
    usageKnown: Object.fromEntries(USAGE_FIELDS.map((key) => [key, true]))
  };
  if (!hasPriorTiming) return telemetry;
  for (const key of USAGE_FIELDS) {
    const legacyKey = {
      input_tokens: 'inputTokens', cached_input_tokens: 'cachedInputTokens',
      cache_write_input_tokens: 'cacheWriteInputTokens', output_tokens: 'outputTokens',
      reasoning_output_tokens: 'reasoningOutputTokens'
    }[key];
    const value = prior.usage?.[key] ?? prior[legacyKey];
    if (Number.isSafeInteger(value) && value >= 0) telemetry.usageTotals[key] = value;
    else telemetry.usageKnown[key] = false;
  }
  return telemetry;
};

export const addAttemptPromptBytes = (telemetry, value) => {
  const dynamic = value?.dynamicPromptUtf8Bytes;
  const effective = value?.effectivePromptUtf8Bytes;
  if (!Number.isSafeInteger(dynamic) || dynamic < 0
    || !Number.isSafeInteger(effective) || effective < dynamic) return;
  telemetry.promptBytes.dynamicTotal += dynamic;
  telemetry.promptBytes.effectiveTotal += effective;
  telemetry.promptBytes.maxEffective = Math.max(telemetry.promptBytes.maxEffective, effective);
  telemetry.promptBytes.attemptCount += 1;
};

export const addAttemptUsage = (telemetry, usage) => {
  for (const key of USAGE_FIELDS) {
    const value = usage?.[key];
    if (telemetry.usageKnown[key] && Number.isSafeInteger(value) && value >= 0) {
      telemetry.usageTotals[key] += value;
    } else {
      telemetry.usageKnown[key] = false;
    }
  }
};

export const finalTiming = (telemetry, { cacheFirstPrompt }) => {
  const usage = Object.fromEntries(USAGE_FIELDS.map((key) => [
    key, telemetry.usageKnown[key] ? telemetry.usageTotals[key] : null
  ]));
  return {
    startedAt: telemetry.startedAt,
    finishedAt: new Date().toISOString(),
    agentSeconds: telemetry.agentSeconds,
    retryCount: telemetry.retryReasons.length,
    retryReasons: [...telemetry.retryReasons],
    cacheFirstPrompt,
    promptBytes: { ...telemetry.promptBytes },
    inputTokens: usage.input_tokens,
    cachedInputTokens: usage.cached_input_tokens,
    cacheWriteInputTokens: usage.cache_write_input_tokens,
    outputTokens: usage.output_tokens,
    reasoningOutputTokens: usage.reasoning_output_tokens,
    usage
  };
};
