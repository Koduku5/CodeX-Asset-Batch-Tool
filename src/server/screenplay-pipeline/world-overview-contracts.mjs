import { createHash } from 'node:crypto';

import { fail } from './contracts.mjs';

export const WORLD_OVERVIEW_TEMPLATE_REVISION = 'complete-screenplay-world-overview-v1';
const CAPABILITY_FINGERPRINT_DOMAIN = 'ka-world-model-capability-v1\0';

export const worldIdentifierIsValid = (value) => typeof value === 'string' && value.length > 0
  && value.length <= 512 && !/[\u0000-\u001f\u007f-\u009f]/u.test(value);

export const worldCapacityEnvelopeIsValid = (value) => (
  Number.isSafeInteger(value?.contextWindowTokens) && value.contextWindowTokens > 0
  && Number.isSafeInteger(value?.outputReservationTokens) && value.outputReservationTokens > 0
  && Number.isSafeInteger(value?.inputTokensUpperBound) && value.inputTokensUpperBound > 0
  && value.inputTokensUpperBound + value.outputReservationTokens <= value.contextWindowTokens
);

export const worldModelCapabilityFingerprint = (value) => createHash('sha256')
  .update(CAPABILITY_FINGERPRINT_DOMAIN, 'utf8')
  .update(JSON.stringify({
    model: value.model,
    contractRevision: value.contractRevision,
    tokenizerFingerprint: value.tokenizerFingerprint,
    contextWindowTokens: value.contextWindowTokens,
    outputReservationTokens: value.outputReservationTokens
  }), 'utf8')
  .digest('hex');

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
    'capabilityFingerprint', 'contextWindowTokens', 'contractRevision', 'model',
    'outputReservationTokens', 'tokenizerFingerprint'
  ];
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join('\0') !== keys.sort().join('\0')
    || typeof value.model !== 'string' || !value.model
    || typeof value.contractRevision !== 'string' || !value.contractRevision
    || !/^[a-f0-9]{64}$/u.test(value.tokenizerFingerprint ?? '')
    || !/^[a-f0-9]{64}$/u.test(value.capabilityFingerprint ?? '')
    || !Number.isSafeInteger(value.contextWindowTokens) || value.contextWindowTokens < 1
    || !Number.isSafeInteger(value.outputReservationTokens) || value.outputReservationTokens < 1
    || value.outputReservationTokens >= value.contextWindowTokens
    || value.capabilityFingerprint !== worldModelCapabilityFingerprint(value)) {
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
