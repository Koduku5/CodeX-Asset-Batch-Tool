import { createHash } from 'node:crypto';

import { fail } from './contracts.mjs';

export const WORLD_OVERVIEW_TEMPLATE_REVISION = 'complete-screenplay-world-overview-v1';

export const worldOverviewOutputSchema = () => ({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://ka.local/schemas/screenplay-world-overview/v1',
  type: 'object',
  additionalProperties: false,
  properties: {
    genre: { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S' },
    content: { type: 'string', minLength: 1, maxLength: 20000, pattern: '\\S' }
  },
  required: ['genre', 'content']
});

export const worldOverviewPrompt = (normalizedText) => [
  '你是剧本题材与世界观分析 Agent。只依据下面完整规范化剧本，在一次 turn 中返回题材 genre 与大致世界观 content。',
  '禁止省略、摘要输入、抽样、截断、分块或请求后续 turn；不得生成制作说明、资产目录或其他字段。',
  '<normalized-screenplay>',
  normalizedText,
  '</normalized-screenplay>'
].join('\n');

export const worldOverviewInputFingerprint = ({
  sourceFingerprint, sealReference, model, capabilityFingerprint, prompt, outputSchema
}) => createHash('sha256').update(JSON.stringify({
  templateRevision: WORLD_OVERVIEW_TEMPLATE_REVISION,
  sourceFingerprint,
  sealReference,
  model,
  capabilityFingerprint,
  prompt,
  outputSchema
}), 'utf8').digest('hex');

export const assertWorldModelCapability = (value) => {
  const keys = [
    'capabilityFingerprint', 'contextWindowTokens', 'model', 'outputReservationTokens'
  ];
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join('\0') !== keys.sort().join('\0')
    || typeof value.model !== 'string' || !value.model
    || !/^[a-f0-9]{64}$/u.test(value.capabilityFingerprint ?? '')
    || !Number.isSafeInteger(value.contextWindowTokens) || value.contextWindowTokens < 1
    || !Number.isSafeInteger(value.outputReservationTokens) || value.outputReservationTokens < 1
    || value.outputReservationTokens >= value.contextWindowTokens) {
    fail('WORLD_OVERVIEW_MODEL_CAPABILITY_UNVERIFIED', '无法验证目标模型上下文容量合同');
  }
  return structuredClone(value);
};

export const assertWorldCapacityMeasurement = (value, capability) => {
  const keys = [
    'capabilityFingerprint', 'certainty', 'inputTokensUpperBound', 'model'
  ];
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join('\0') !== keys.sort().join('\0')
    || value.model !== capability.model
    || value.capabilityFingerprint !== capability.capabilityFingerprint
    || value.certainty !== 'upper_bound'
    || !Number.isSafeInteger(value.inputTokensUpperBound) || value.inputTokensUpperBound < 1) {
    fail('WORLD_OVERVIEW_CAPACITY_UNCERTAIN', '无法证明完整世界观调用的 token 上界');
  }
  if (value.inputTokensUpperBound + capability.outputReservationTokens
    > capability.contextWindowTokens) {
    fail('WORLD_OVERVIEW_CONTEXT_CAPACITY_EXCEEDED',
      '完整规范化剧本、固定提示词、schema 与输出保留空间超过目标模型上下文容量');
  }
  return structuredClone(value);
};

