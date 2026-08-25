const ERROR_KEYS = Object.freeze([
  'inputSha256', 'itemId', 'message', 'path', 'payloadSha256', 'reasonCode',
  'repairable', 'stage', 'subjectKey'
]);
const REASONS = new Set([
  'SCHEMA_VALIDATION_FAILED', 'SEMANTIC_VALIDATION_FAILED',
  'UNKNOWN_SUBJECT_REFERENCE', 'UNSUPPORTED_WIRE_VERSION'
]);
const STAGES = new Set(['observation', 'exclusion', 'identity', 'visual', 'production']);
const SHA256 = /^[a-f0-9]{64}$/u;
const SERIALIZED_PREFIX = 'KA_ASSET_ENGINE_ERROR ';

export const validateReceiptErrorDetails = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join('|') !== [...ERROR_KEYS].sort().join('|')
    || !STAGES.has(value.stage)
    || typeof value.itemId !== 'string' || !value.itemId || value.itemId.length > 512
    || typeof value.inputSha256 !== 'string' || !SHA256.test(value.inputSha256)
    || typeof value.payloadSha256 !== 'string' || !SHA256.test(value.payloadSha256)
    || !REASONS.has(value.reasonCode)
    || typeof value.path !== 'string' || !value.path || value.path.length > 512
    || typeof value.message !== 'string' || !value.message || value.message.length > 16 * 1024
    || (value.subjectKey !== null && (typeof value.subjectKey !== 'string'
      || !value.subjectKey || value.subjectKey.length > 512))
    || value.repairable !== true) return null;
  return Object.freeze({ ...value });
};

export const parseSerializedReceiptError = (text) => {
  const line = String(text ?? '').split(/\r?\n/gu)
    .map((value) => value.slice(value.indexOf(SERIALIZED_PREFIX)))
    .find((value) => value.startsWith(SERIALIZED_PREFIX));
  if (!line) return null;
  try {
    const value = JSON.parse(line.slice(SERIALIZED_PREFIX.length));
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).sort().join('|') !== 'code|details'
      || value.code !== 'INVALID_AGENT_RECEIPT') return null;
    return validateReceiptErrorDetails(value.details);
  } catch {
    return null;
  }
};
