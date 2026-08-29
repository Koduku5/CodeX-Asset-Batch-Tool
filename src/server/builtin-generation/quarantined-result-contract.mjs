import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';

import {
  MANAGED_CODEX_LANES,
  validateManagedClaimId,
  validateManagedExecutionId
} from '../managed-codex-workspace/contracts.mjs';

export const QUARANTINED_RESULT_VERSION = 1;

export const QUARANTINED_RESULT_ACTIONS = Object.freeze([
  'recheck_quarantined_result',
  'discard_quarantined_result'
]);

export const QUARANTINE_REASON_CODES = Object.freeze([
  'ACCOUNT_IDENTITY_HASH_MISMATCH',
  'PROJECT_ID_MISMATCH',
  'LANE_MISMATCH',
  'SLOT_MISMATCH',
  'CLAIM_ID_MISMATCH',
  'NONCE_MISMATCH',
  'EXECUTION_ID_MISMATCH',
  'FENCE_EPOCH_MISMATCH',
  'RUNTIME_GENERATION_MISMATCH',
  'THREAD_ID_MISMATCH',
  'TURN_ID_MISMATCH',
  'ITEM_ID_MISMATCH',
  'PROMPT_EVIDENCE_MISMATCH',
  'PNG_SHA256_MISMATCH',
  'SOURCE_FINGERPRINT_CHANGED',
  'REFERENCE_FINGERPRINT_CHANGED',
  'MULTIPLE_IMAGE_CANDIDATES',
  'INVOCATION_RECEIPT_CONFLICT',
  'FORMAL_OUTPUT_HASH_CONFLICT',
  'GALLERY_RECEIPT_CONFLICT',
  'PROJECT_ROOT_IDENTITY_CONFLICT',
  'ASSET_IDENTITY_CONFLICT',
  'FORMAL_VERSION_POINTER_CONFLICT',
  'PROJECT_INTEGRITY_GATE_ACTIVE',
  'CANCELLATION_EVIDENCE_INCOMPLETE',
  'MANAGED_THREAD_STEERED'
]);

const PROJECT_BLOCKING_REASON_CODES = new Set([
  'FORMAL_OUTPUT_HASH_CONFLICT',
  'GALLERY_RECEIPT_CONFLICT',
  'PROJECT_ROOT_IDENTITY_CONFLICT',
  'ASSET_IDENTITY_CONFLICT',
  'FORMAL_VERSION_POINTER_CONFLICT'
]);

const REASON_CODES = new Set(QUARANTINE_REASON_CODES);
const ACTIONS = new Set(QUARANTINED_RESULT_ACTIONS);
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const SAFE_OPAQUE_ID = /^[^\u0000-\u001f\u007f-\u009f]{1,512}$/u;
const ASSET_KEY_PATTERN = /^[^\u0000-\u001f\u007f-\u009f]{1,1024}$/u;
const EXACT_KEYS = Object.freeze([
  'version',
  'claimId',
  'executionId',
  'lane',
  'assetKey',
  'reasonCode',
  'message',
  'generatedImagePath',
  'pngSha256',
  'threadId',
  'turnId',
  'itemId',
  'createdAt',
  'availableActions'
]);

const isRecord = (value) => value !== null && typeof value === 'object'
  && !Array.isArray(value);

const exactKeys = (value, expected) => isRecord(value)
  && Object.keys(value).sort().join('\0') === [...expected].sort().join('\0');

const fail = (message) => {
  throw new Error(`隔离结果无效：${message}`);
};

const canonicalTime = (value, label) => {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    fail(`${label} 必须是时间`);
  }
  const canonical = new Date(value).toISOString();
  if (canonical !== value) fail(`${label} 必须是 canonical ISO-8601 UTC 时间`);
  return canonical;
};

const boundedText = (value, label, maximumLength, { empty = false } = {}) => {
  if (typeof value !== 'string'
    || (!empty && value.length === 0)
    || value.length > maximumLength
    || /[\u0000-\u001f\u007f]/u.test(value)) {
    fail(`${label} 内容无效`);
  }
  return value;
};

const opaqueIdOrNull = (value, label) => {
  if (value === null) return null;
  if (typeof value !== 'string' || !SAFE_OPAQUE_ID.test(value)) fail(`${label} 无效`);
  return value;
};

const normalizeActions = (value) => {
  if (!Array.isArray(value) || value.length < 1 || value.length > ACTIONS.size
    || new Set(value).size !== value.length
    || value.some((action) => !ACTIONS.has(action))) {
    fail('availableActions 必须是无重复的受支持动作');
  }
  const ordered = QUARANTINED_RESULT_ACTIONS.filter((action) => value.includes(action));
  if (ordered.join('\0') !== value.join('\0')) {
    fail('availableActions 顺序无效');
  }
  return Object.freeze(ordered);
};

export const quarantineReasonRequiresProjectBlock = (reasonCode) => {
  if (!REASON_CODES.has(reasonCode)) fail('reasonCode 不受支持');
  return PROJECT_BLOCKING_REASON_CODES.has(reasonCode);
};

export const validateQuarantinedResult = (value) => {
  if (!exactKeys(value, EXACT_KEYS) || value.version !== QUARANTINED_RESULT_VERSION) {
    fail('字段不完整、包含未知字段或版本不受支持');
  }
  const claimId = validateManagedClaimId(value.claimId);
  const executionId = validateManagedExecutionId(value.executionId);
  if (!MANAGED_CODEX_LANES.includes(value.lane)) fail('lane 不受支持');
  if (typeof value.assetKey !== 'string' || !ASSET_KEY_PATTERN.test(value.assetKey)) {
    fail('assetKey 无效');
  }
  if (!REASON_CODES.has(value.reasonCode)) fail('reasonCode 不受支持');
  const message = boundedText(value.message, 'message', 500);
  if (!(value.generatedImagePath === null
    || (typeof value.generatedImagePath === 'string'
      && value.generatedImagePath.length <= 32_767
      && !value.generatedImagePath.includes('\0')
      && isAbsolute(value.generatedImagePath)))) {
    fail('generatedImagePath 必须为空或绝对路径');
  }
  if (!(value.pngSha256 === null || SHA256_PATTERN.test(value.pngSha256))) {
    fail('pngSha256 必须为空或小写 SHA-256');
  }
  if ((value.generatedImagePath === null) !== (value.pngSha256 === null)) {
    fail('generatedImagePath 与 pngSha256 必须同时存在或同时为空');
  }
  return Object.freeze({
    version: QUARANTINED_RESULT_VERSION,
    claimId,
    executionId,
    lane: value.lane,
    assetKey: value.assetKey,
    reasonCode: value.reasonCode,
    message,
    generatedImagePath: value.generatedImagePath,
    pngSha256: value.pngSha256,
    threadId: opaqueIdOrNull(value.threadId, 'threadId'),
    turnId: opaqueIdOrNull(value.turnId, 'turnId'),
    itemId: opaqueIdOrNull(value.itemId, 'itemId'),
    createdAt: canonicalTime(value.createdAt, 'createdAt'),
    availableActions: normalizeActions(value.availableActions)
  });
};

export const createQuarantinedResult = (input) => validateQuarantinedResult({
  version: QUARANTINED_RESULT_VERSION,
  claimId: input?.claimId,
  executionId: input?.executionId,
  lane: input?.lane,
  assetKey: input?.assetKey,
  reasonCode: input?.reasonCode,
  message: input?.message,
  generatedImagePath: input?.generatedImagePath ?? null,
  pngSha256: input?.pngSha256 ?? null,
  threadId: input?.threadId ?? null,
  turnId: input?.turnId ?? null,
  itemId: input?.itemId ?? null,
  createdAt: input?.createdAt,
  availableActions: input?.availableActions ?? QUARANTINED_RESULT_ACTIONS
});

export const quarantinedResultSha256 = (value) => createHash('sha256')
  .update(JSON.stringify(validateQuarantinedResult(value)))
  .digest('hex');

export const validateQuarantinedResults = (value, { maximum = 50_000 } = {}) => {
  if (!Number.isSafeInteger(maximum) || maximum < 0 || maximum > 50_000) {
    throw new TypeError('maximum must be between 0 and 50000');
  }
  if (!Array.isArray(value) || value.length > maximum) fail('quarantinedResults 数量超限');
  const claimIds = new Set();
  const results = value.map((entry) => {
    const result = validateQuarantinedResult(entry);
    if (claimIds.has(result.claimId)) fail('同一 claimId 只能有一个隔离结果');
    claimIds.add(result.claimId);
    return result;
  });
  return Object.freeze(results);
};
