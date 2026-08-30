import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import {
  isAbsolute,
  dirname,
  parse,
  resolve
} from 'node:path';

import {
  CLAIM_FENCE_FIELDS,
  CLAIM_FENCE_LANES,
  CLAIM_STABLE_STATE_RANK,
  CLAIM_STABLE_STATES,
  advanceClaimFenceStableStateV1,
  applyClaimFenceOverlayV1,
  assertClaimFenceV1,
  clearClaimFenceOverlayV1,
  initialClaimFenceStateV1,
  normalizeClaimFenceStateV1,
  normalizeClaimFenceV1,
  retireClaimFenceStateV1
} from '../../engine/scripts/lib/imagegen-claim-contract.mjs';
import {
  acquirePipelineLock,
  releasePipelineLock
} from '../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import { writeJsonFileAtomic } from './storage/atomic-json-file.mjs';

export const IMAGEGEN_PROJECT_CLAIM_JOURNAL_VERSION = 1;
export const IMAGEGEN_PROJECT_CLAIM_JOURNAL_MAX_PHASE_EVIDENCE_BYTES = 32 * 1024;

const MAX_JOURNAL_BYTES = 16 * 1024 * 1024;
const MAX_CLAIMS = 4096;
const MAX_REFERENCE_FINGERPRINTS = 16;
const MAX_INTEGRITY_DISPOSITIONS = 16;
const MAX_FINGERPRINT_BYTES = 64 * 1024;
const MAX_JSON_DEPTH = 16;
const MAX_JSON_NODES = 4096;
const MAX_JSON_STRING_BYTES = 32 * 1024;
const LOCK_RETRY_LIMIT = 200;
const LOCK_RETRY_DELAY_MS = 20;
const LOCK_RELEASE_RETRY_LIMIT = 3;
const LOCK_RELEASE_RETRY_WINDOW_MS = 500;
const LOCK_RELEASE_RETRY_BASE_DELAY_MS = 20;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const DATA_URI_BASE64 = /data:[^,]{0,256};base64,/iu;
const LONG_BASE64 = /^(?:[A-Za-z0-9+/]{4}){64,}(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;
const LONG_BASE64_URL = /^[A-Za-z0-9_-]{256,}={0,2}$/u;
const LANE_SET = new Set(CLAIM_FENCE_LANES);
const RECOVERABLE_OVERLAYS = new Set(['retry_wait', 'environment_blocked']);
const DIRECTORY_SYNC_UNSUPPORTED_CODES = new Set([
  'EACCES', 'EBADF', 'EINVAL', 'EISDIR', 'ENOSYS', 'ENOTSUP', 'EPERM'
]);

const JOURNAL_KEYS = Object.freeze([
  'version',
  'projectId',
  'projectRootIdentity',
  'lane',
  'createdAt',
  'updatedAt',
  'claims'
]);
const CLAIM_KEYS = Object.freeze([
  'queueItemKey',
  'fence',
  'state',
  'promptSha256',
  'sourceImageFingerprint',
  'referenceFingerprints',
  'createdAt',
  'updatedAt',
  'overlayDiagnostic',
  'integrityBlockId',
  'phaseEvidence',
  'integrityDispositions',
  'replacementOf'
]);
const INITIALIZE_KEYS = Object.freeze([
  'queueItemKey',
  'fence',
  'promptSha256',
  'sourceImageFingerprint',
  'referenceFingerprints'
]);
const DIAGNOSTIC_KEYS = Object.freeze(['reasonCode', 'message', 'observedAt']);
const PHASE_EVIDENCE_KEYS = Object.freeze([
  'stableState',
  'evidenceSummary',
  'observedAt'
]);
const INTEGRITY_DISPOSITION_KEYS = Object.freeze([
  'action',
  'blockId',
  'blockedDiagnostic',
  'evidenceFingerprint',
  'evidenceSummary',
  'requeue',
  'replacementFence',
  'resolvedAt'
]);
const RECHECK_INTEGRITY_KEYS = Object.freeze([
  'action',
  'expectedBlockId',
  'evidenceFingerprint',
  'evidenceSummary'
]);
const DISCARD_INTEGRITY_KEYS = Object.freeze([
  'action',
  'expectedBlockId',
  'requeue',
  'retirementDiagnostic',
  'evidenceSummary',
  'replacement'
]);
const REPLACEMENT_OF_KEYS = Object.freeze(['blockId', 'fence']);

const targetOperations = new Map();

const isRecord = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

const exactKeys = (value, expected) => {
  if (!isRecord(value)) return false;
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.some((key) => typeof key !== 'string')) return false;
  const keys = Object.keys(value);
  return ownKeys.length === keys.length
    && keys.length === expected.length
    && keys.every((key) => expected.includes(key));
};

const deepFreeze = (value) => {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const entry of Array.isArray(value) ? value : Object.values(value)) deepFreeze(entry);
  return Object.freeze(value);
};

const cloneFrozen = (value) => deepFreeze(structuredClone(value));

const frozenDetails = (details) => deepFreeze(structuredClone(
  isRecord(details) ? details : {}
));

export class ImagegenProjectClaimJournalError extends Error {
  constructor(code, message, { details = {}, cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ImagegenProjectClaimJournalError';
    this.code = code;
    this.details = frozenDetails(details);
  }
}

const fail = (code, message, options = undefined) => {
  throw new ImagegenProjectClaimJournalError(code, message, options);
};

const assertExactRecord = (value, fields, label, code) => {
  if (!exactKeys(value, fields)) {
    fail(code, `${label} 必须只包含固定字段`, {
      details: {
        expectedFields: fields,
        observedFields: isRecord(value)
          ? Reflect.ownKeys(value).map((key) => String(key))
          : []
      }
    });
  }
};

const safeText = (value, label, maximumLength = 512) => {
  if (typeof value !== 'string' || value.length < 1 || value.length > maximumLength
    || value.trim() !== value || CONTROL_CHARACTERS.test(value)) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INPUT_INVALID',
      `${label} 必须是非空、已 trim、无控制字符的有界字符串`
    );
  }
  return value;
};

const normalizeScope = ({ projectId, projectRootIdentity, lane } = {}) => {
  const normalizedLane = safeText(lane, 'lane');
  if (!LANE_SET.has(normalizedLane)) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INPUT_INVALID',
      'lane 必须是 ClaimFenceV1 canonical lane'
    );
  }
  return deepFreeze({
    projectId: safeText(projectId, 'projectId'),
    projectRootIdentity: safeText(projectRootIdentity, 'projectRootIdentity', 1024),
    lane: normalizedLane
  });
};

const canonicalNonRootFile = (value, label) => {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')
    || !isAbsolute(value)) {
    throw new TypeError(`${label} must be an absolute canonical file path`);
  }
  const normalized = resolve(value);
  if (normalized !== value || normalized === parse(normalized).root) {
    throw new TypeError(`${label} must be canonical and cannot be a filesystem root`);
  }
  return normalized;
};

const timestampMilliseconds = (value) => {
  if (typeof value !== 'string') return null;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value
    ? milliseconds
    : null;
};

const normalizeTimestamp = (value, label) => {
  if (timestampMilliseconds(value) === null) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
      `${label} 必须是精确 ISO timestamp`
    );
  }
  return value;
};

const currentTimestamp = (now, previous = null) => {
  const value = now();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError('now must return a valid Date');
  }
  const result = value.toISOString();
  if (previous !== null && Date.parse(result) < Date.parse(previous)) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_JOURNAL_CLOCK_ROLLBACK',
      '系统时间早于 claim journal 的最新事务时间，拒绝写入'
    );
  }
  return result;
};

const looksLikeBase64Payload = (value) => DATA_URI_BASE64.test(value)
  || (Buffer.byteLength(value, 'utf8') >= 256
    && (LONG_BASE64.test(value) || LONG_BASE64_URL.test(value)));

const normalizeBoundedJson = (value, label, maximumBytes) => {
  let nodes = 0;
  const seen = new Set();

  const visit = (entry, depth, path) => {
    nodes += 1;
    if (nodes > MAX_JSON_NODES || depth > MAX_JSON_DEPTH) {
      fail(
        'IMAGEGEN_PROJECT_CLAIM_EVIDENCE_TOO_LARGE',
        `${label} 超出 JSON 深度或节点上限`,
        { details: { path } }
      );
    }
    if (entry === null || typeof entry === 'boolean') return entry;
    if (typeof entry === 'number') {
      if (!Number.isFinite(entry)) {
        fail(
          'IMAGEGEN_PROJECT_CLAIM_EVIDENCE_INVALID',
          `${label} 只能包含有限 JSON number`,
          { details: { path } }
        );
      }
      return Object.is(entry, -0) ? 0 : entry;
    }
    if (typeof entry === 'string') {
      if (Buffer.byteLength(entry, 'utf8') > MAX_JSON_STRING_BYTES) {
        fail(
          'IMAGEGEN_PROJECT_CLAIM_EVIDENCE_TOO_LARGE',
          `${label} 包含超长字符串`,
          { details: { path } }
        );
      }
      if (looksLikeBase64Payload(entry)) {
        fail(
          'IMAGEGEN_PROJECT_CLAIM_EVIDENCE_BASE64_FORBIDDEN',
          `${label} 只能保存摘要，禁止 base64 或 data URI payload`,
          { details: { path } }
        );
      }
      return entry;
    }
    if (typeof entry !== 'object') {
      fail(
        'IMAGEGEN_PROJECT_CLAIM_EVIDENCE_INVALID',
        `${label} 必须是 plain JSON`,
        { details: { path } }
      );
    }
    if (seen.has(entry)) {
      fail(
        'IMAGEGEN_PROJECT_CLAIM_EVIDENCE_INVALID',
        `${label} 不能包含循环引用`,
        { details: { path } }
      );
    }
    seen.add(entry);
    if (Array.isArray(entry)) {
      const keys = Reflect.ownKeys(entry);
      const expectedKeys = Array.from({ length: entry.length }, (_, index) => String(index));
      const descriptors = Object.getOwnPropertyDescriptors(entry);
      if (keys.length !== expectedKeys.length + 1
        || keys.at(-1) !== 'length'
        || expectedKeys.some((key, index) => {
          const descriptor = descriptors[key];
          return keys[index] !== key
            || !descriptor?.enumerable
            || !Object.hasOwn(descriptor, 'value');
        })) {
        fail(
          'IMAGEGEN_PROJECT_CLAIM_EVIDENCE_INVALID',
          `${label} 的 array 必须连续且无额外属性`,
          { details: { path } }
        );
      }
      const result = expectedKeys.map((key, index) => visit(
        descriptors[key].value,
        depth + 1,
        `${path}[${index}]`
      ));
      seen.delete(entry);
      return result;
    }
    if (!isRecord(entry)) {
      fail(
        'IMAGEGEN_PROJECT_CLAIM_EVIDENCE_INVALID',
        `${label} 只能包含 plain object`,
        { details: { path } }
      );
    }
    const ownKeys = Reflect.ownKeys(entry);
    if (ownKeys.some((key) => typeof key !== 'string')) {
      fail(
        'IMAGEGEN_PROJECT_CLAIM_EVIDENCE_INVALID',
        `${label} 不能包含 symbol key`,
        { details: { path } }
      );
    }
    const descriptors = Object.getOwnPropertyDescriptors(entry);
    const keys = Object.keys(entry).sort();
    if (ownKeys.length !== keys.length || keys.some((key) => {
      const descriptor = descriptors[key];
      return !descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')
        || key.length === 0 || key.length > 256 || CONTROL_CHARACTERS.test(key)
        || key === '__proto__';
    })) {
      fail(
        'IMAGEGEN_PROJECT_CLAIM_EVIDENCE_INVALID',
        `${label} 的 object key/property 不符合 plain JSON 合同`,
        { details: { path } }
      );
    }
    const result = {};
    for (const key of keys) {
      Object.defineProperty(result, key, {
        value: visit(descriptors[key].value, depth + 1, `${path}.${key}`),
        enumerable: true,
        writable: true,
        configurable: true
      });
    }
    seen.delete(entry);
    return result;
  };

  const normalized = visit(value, 0, '$');
  const byteLength = Buffer.byteLength(JSON.stringify(normalized), 'utf8');
  if (byteLength > maximumBytes) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_EVIDENCE_TOO_LARGE',
      `${label} 超出 ${maximumBytes} bytes 摘要上限`,
      { details: { byteLength, maximumBytes } }
    );
  }
  return normalized;
};

const normalizeFingerprint = (value, label, { nullable = false } = {}) => {
  if (nullable && value === null) return null;
  return normalizeBoundedJson(value, label, MAX_FINGERPRINT_BYTES);
};

const normalizeReferenceFingerprints = (value) => {
  if (!Array.isArray(value) || value.length > MAX_REFERENCE_FINGERPRINTS) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INPUT_INVALID',
      `referenceFingerprints 必须是最多 ${MAX_REFERENCE_FINGERPRINTS} 项的数组`
    );
  }
  return value.map((entry, index) => normalizeFingerprint(
    entry,
    `referenceFingerprints[${index}]`
  ));
};

const normalizePromptSha256 = (value) => {
  if (typeof value !== 'string' || !SHA256.test(value)) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INPUT_INVALID',
      'promptSha256 必须是 64 位小写 SHA-256 hex'
    );
  }
  return value;
};

const normalizeDiagnostic = (value, label = 'diagnostic') => {
  assertExactRecord(
    value,
    DIAGNOSTIC_KEYS,
    label,
    'IMAGEGEN_PROJECT_CLAIM_DIAGNOSTIC_INVALID'
  );
  return {
    reasonCode: safeText(value.reasonCode, `${label}.reasonCode`, 256),
    message: safeText(value.message, `${label}.message`, 4096),
    observedAt: normalizeTimestamp(value.observedAt, `${label}.observedAt`)
  };
};

const deriveIntegrityBlockId = ({ fence, diagnostic, ordinal }) => (
  createHash('sha256').update(JSON.stringify({
    version: 1,
    fence,
    diagnostic,
    ordinal
  })).digest('hex')
);

const normalizePhaseEvidenceEntry = (value, index) => {
  assertExactRecord(
    value,
    PHASE_EVIDENCE_KEYS,
    `phaseEvidence[${index}]`,
    'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID'
  );
  return {
    stableState: value.stableState,
    evidenceSummary: normalizeBoundedJson(
      value.evidenceSummary,
      `phaseEvidence[${index}].evidenceSummary`,
      IMAGEGEN_PROJECT_CLAIM_JOURNAL_MAX_PHASE_EVIDENCE_BYTES
    ),
    observedAt: normalizeTimestamp(
      value.observedAt,
      `phaseEvidence[${index}].observedAt`
    )
  };
};

const normalizeIntegrityDispositionEntry = (value, index) => {
  assertExactRecord(
    value,
    INTEGRITY_DISPOSITION_KEYS,
    `integrityDispositions[${index}]`,
    'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID'
  );
  if (!['recheck_quarantined_result', 'discard_quarantined_result'].includes(value.action)
    || typeof value.blockId !== 'string'
    || !SHA256.test(value.blockId)
    || typeof value.requeue !== 'boolean'
    || (value.action === 'recheck_quarantined_result' && value.requeue !== false)
    || (value.action === 'discard_quarantined_result'
      && value.evidenceFingerprint !== null)
    || (value.action === 'recheck_quarantined_result'
      && (typeof value.evidenceFingerprint !== 'string'
        || !SHA256.test(value.evidenceFingerprint)))
    || (value.requeue && value.replacementFence === null)
    || (!value.requeue && value.replacementFence !== null)) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
      `integrityDispositions[${index}] 的 action/requeue/evidenceFingerprint 不合法`
    );
  }
  return {
    action: value.action,
    blockId: value.blockId,
    blockedDiagnostic: normalizeDiagnostic(
      value.blockedDiagnostic,
      `integrityDispositions[${index}].blockedDiagnostic`
    ),
    evidenceFingerprint: value.evidenceFingerprint,
    evidenceSummary: normalizeBoundedJson(
      value.evidenceSummary,
      `integrityDispositions[${index}].evidenceSummary`,
      IMAGEGEN_PROJECT_CLAIM_JOURNAL_MAX_PHASE_EVIDENCE_BYTES
    ),
    requeue: value.requeue,
    replacementFence: value.replacementFence === null
      ? null
      : normalizeFence(value.replacementFence),
    resolvedAt: normalizeTimestamp(
      value.resolvedAt,
      `integrityDispositions[${index}].resolvedAt`
    )
  };
};

const normalizeIntegrityDispositions = (value, claimIndex, createdAt, updatedAt, scope) => {
  if (!Array.isArray(value) || value.length > MAX_INTEGRITY_DISPOSITIONS) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
      `claims[${claimIndex}].integrityDispositions 必须是最多 ${MAX_INTEGRITY_DISPOSITIONS} 项的数组`
    );
  }
  const entries = value.map(normalizeIntegrityDispositionEntry);
  let previousResolvedAt = createdAt;
  const blockIds = new Set();
  let discardSeen = false;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (blockIds.has(entry.blockId)
      || discardSeen
      || (entry.action === 'discard_quarantined_result'
        && index !== entries.length - 1)) {
      fail(
        'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
        '每次 block 只能处置一次，discard 必须是 claim 最后一条 disposition',
        { details: { claimIndex, dispositionIndex: index } }
      );
    }
    blockIds.add(entry.blockId);
    if (entry.action === 'discard_quarantined_result') discardSeen = true;
    if (Date.parse(entry.blockedDiagnostic.observedAt) < Date.parse(createdAt)
      || Date.parse(entry.blockedDiagnostic.observedAt) > Date.parse(entry.resolvedAt)
      || Date.parse(entry.resolvedAt) < Date.parse(previousResolvedAt)
      || Date.parse(entry.resolvedAt) > Date.parse(updatedAt)) {
      fail(
        'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
        'integrity disposition 时间不在 claim 生命周期内或不是单调记录',
        { details: { claimIndex, dispositionIndex: index } }
      );
    }
    if (entry.replacementFence !== null
      && (entry.replacementFence.projectId !== scope.projectId
        || entry.replacementFence.lane !== scope.lane)) {
      fail(
        'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
        'integrity disposition replacement fence 不属于 journal scope',
        { details: { claimIndex, dispositionIndex: index } }
      );
    }
    previousResolvedAt = entry.resolvedAt;
  }
  return entries;
};

const normalizeReplacementOf = (value, claimIndex, scope) => {
  if (value === null) return null;
  assertExactRecord(
    value,
    REPLACEMENT_OF_KEYS,
    `claims[${claimIndex}].replacementOf`,
    'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID'
  );
  if (typeof value.blockId !== 'string' || !SHA256.test(value.blockId)) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
      `claims[${claimIndex}].replacementOf.blockId 不合法`
    );
  }
  const fence = normalizeFence(value.fence);
  if (fence.projectId !== scope.projectId || fence.lane !== scope.lane) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
      'replacementOf fence 不属于 journal scope',
      { details: { claimIndex } }
    );
  }
  return { blockId: value.blockId, fence };
};

const normalizeState = (value) => {
  try {
    return normalizeClaimFenceStateV1(value);
  } catch (cause) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
      'claim state 不符合 ClaimFenceStateV1',
      { cause }
    );
  }
};

const normalizeFence = (value) => {
  try {
    return normalizeClaimFenceV1(value);
  } catch (cause) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
      'claim fence 不符合 ClaimFenceV1',
      { cause }
    );
  }
};

const isTerminal = (claim) => claim.state.stableState === 'completed'
  || claim.state.overlay === 'retired';

const normalizeStoredClaim = (value, scope, claimIndex) => {
  assertExactRecord(
    value,
    CLAIM_KEYS,
    `claims[${claimIndex}]`,
    'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID'
  );
  const fence = normalizeFence(value.fence);
  if (fence.projectId !== scope.projectId || fence.lane !== scope.lane) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
      'claim fence 与 journal project/lane scope 不一致',
      { details: { claimIndex } }
    );
  }
  const state = normalizeState(value.state);
  const createdAt = normalizeTimestamp(value.createdAt, `claims[${claimIndex}].createdAt`);
  const updatedAt = normalizeTimestamp(value.updatedAt, `claims[${claimIndex}].updatedAt`);
  if (Date.parse(updatedAt) < Date.parse(createdAt)) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
      'claim updatedAt 不能早于 createdAt',
      { details: { claimIndex } }
    );
  }
  const overlayDiagnostic = value.overlayDiagnostic === null
    ? null
    : normalizeDiagnostic(value.overlayDiagnostic, `claims[${claimIndex}].overlayDiagnostic`);
  if ((state.overlay === null) !== (overlayDiagnostic === null)) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
      'claim overlay 与 overlayDiagnostic 必须同时存在或同时为空',
      { details: { claimIndex } }
    );
  }
  const integrityBlockId = value.integrityBlockId;
  if (!((integrityBlockId === null && state.overlay !== 'integrity_blocked')
    || (typeof integrityBlockId === 'string'
      && SHA256.test(integrityBlockId)
      && state.overlay === 'integrity_blocked'))) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
      'integrityBlockId 必须且只能与当前 integrity_blocked overlay 同时存在',
      { details: { claimIndex } }
    );
  }
  if (overlayDiagnostic !== null
    && (Date.parse(overlayDiagnostic.observedAt) < Date.parse(createdAt)
      || Date.parse(overlayDiagnostic.observedAt) > Date.parse(updatedAt))) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
      'overlayDiagnostic 时间不在 claim 生命周期内',
      { details: { claimIndex } }
    );
  }
  if (!Array.isArray(value.phaseEvidence)) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
      'phaseEvidence 必须是数组',
      { details: { claimIndex } }
    );
  }
  const phaseEvidence = value.phaseEvidence.map(normalizePhaseEvidenceEntry);
  const stableRank = CLAIM_STABLE_STATE_RANK[state.stableState];
  if (phaseEvidence.length !== stableRank) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
      'phaseEvidence 必须逐阶段完整记录到当前 stableState',
      { details: { claimIndex, stableState: state.stableState } }
    );
  }
  let previousEvidenceAt = createdAt;
  for (let index = 0; index < phaseEvidence.length; index += 1) {
    const entry = phaseEvidence[index];
    const expectedState = CLAIM_STABLE_STATES[index + 1];
    if (entry.stableState !== expectedState
      || Date.parse(entry.observedAt) < Date.parse(previousEvidenceAt)
      || Date.parse(entry.observedAt) > Date.parse(updatedAt)) {
      fail(
        'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
        'phaseEvidence 阶段或时间不是单调连续记录',
        { details: { claimIndex, phaseIndex: index, expectedState } }
      );
    }
    previousEvidenceAt = entry.observedAt;
  }
  const integrityDispositions = normalizeIntegrityDispositions(
    value.integrityDispositions,
    claimIndex,
    createdAt,
    updatedAt,
    scope
  );
  for (let dispositionIndex = 0;
    dispositionIndex < integrityDispositions.length;
    dispositionIndex += 1) {
    const disposition = integrityDispositions[dispositionIndex];
    const expectedBlockId = deriveIntegrityBlockId({
      fence,
      diagnostic: disposition.blockedDiagnostic,
      ordinal: dispositionIndex
    });
    if (disposition.blockId !== expectedBlockId) {
      fail(
        'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
        'integrity disposition blockId 与 claim/diagnostic/ordinal 不一致',
        { details: { claimIndex, dispositionIndex } }
      );
    }
  }
  if (state.overlay === 'integrity_blocked'
    && integrityDispositions.length > 0
    && Date.parse(overlayDiagnostic.observedAt)
      < Date.parse(integrityDispositions.at(-1).resolvedAt)) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
      '当前 integrity block 必须晚于最后一次已解决的 disposition',
      { details: { claimIndex } }
    );
  }
  if (state.overlay === 'integrity_blocked'
    && integrityBlockId !== deriveIntegrityBlockId({
      fence,
      diagnostic: overlayDiagnostic,
      ordinal: integrityDispositions.length
    })) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
      '当前 integrityBlockId 与 claim/diagnostic/ordinal 不一致',
      { details: { claimIndex } }
    );
  }
  const replacementOf = normalizeReplacementOf(value.replacementOf, claimIndex, scope);
  return {
    queueItemKey: safeText(value.queueItemKey, `claims[${claimIndex}].queueItemKey`, 2048),
    fence,
    state,
    promptSha256: normalizePromptSha256(value.promptSha256),
    sourceImageFingerprint: normalizeFingerprint(
      value.sourceImageFingerprint,
      `claims[${claimIndex}].sourceImageFingerprint`,
      { nullable: true }
    ),
    referenceFingerprints: normalizeReferenceFingerprints(value.referenceFingerprints),
    createdAt,
    updatedAt,
    overlayDiagnostic,
    integrityBlockId,
    phaseEvidence,
    integrityDispositions,
    replacementOf
  };
};

const normalizeStoredJournal = (value, expectedScope = null) => {
  assertExactRecord(
    value,
    JOURNAL_KEYS,
    'Claim Journal v1',
    'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID'
  );
  if (value.version !== IMAGEGEN_PROJECT_CLAIM_JOURNAL_VERSION) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
      'Claim Journal 版本不是严格 version 1；禁止伪迁移',
      { details: { observedVersion: value.version } }
    );
  }
  const scope = normalizeScope(value);
  if (expectedScope !== null && (
    scope.projectId !== expectedScope.projectId
    || scope.projectRootIdentity !== expectedScope.projectRootIdentity
    || scope.lane !== expectedScope.lane
  )) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_JOURNAL_SCOPE_CONFLICT',
      'Claim Journal projectId/projectRootIdentity/lane 已固定且不匹配',
      {
        details: {
          expected: expectedScope,
          observed: scope
        }
      }
    );
  }
  const createdAt = normalizeTimestamp(value.createdAt, 'journal.createdAt');
  const updatedAt = normalizeTimestamp(value.updatedAt, 'journal.updatedAt');
  if (Date.parse(updatedAt) < Date.parse(createdAt)) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
      'journal.updatedAt 不能早于 createdAt'
    );
  }
  if (!Array.isArray(value.claims) || value.claims.length > MAX_CLAIMS) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
      `journal.claims 必须是最多 ${MAX_CLAIMS} 项的数组`
    );
  }
  const claims = value.claims.map((claim, index) => normalizeStoredClaim(claim, scope, index));
  const claimIds = new Set();
  const nonces = new Set();
  const activeQueueItems = new Set();
  const activeExecutionSlots = new Set();
  let previousCreatedAt = createdAt;
  for (let index = 0; index < claims.length; index += 1) {
    const claim = claims[index];
    if (Date.parse(claim.createdAt) < Date.parse(previousCreatedAt)
      || Date.parse(claim.createdAt) < Date.parse(createdAt)
      || Date.parse(claim.updatedAt) > Date.parse(updatedAt)
      || claimIds.has(claim.fence.claimId)
      || nonces.has(claim.fence.nonce)) {
      fail(
        'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
        'claim 历史时间或 claimId/nonce 唯一性不合法',
        { details: { claimIndex: index } }
      );
    }
    previousCreatedAt = claim.createdAt;
    claimIds.add(claim.fence.claimId);
    nonces.add(claim.fence.nonce);
    if (!isTerminal(claim)) {
      const executionSlot = JSON.stringify([claim.fence.executionId, claim.fence.slot]);
      if (activeQueueItems.has(claim.queueItemKey)) {
        fail(
          'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
          '同 queueItemKey 存在多个非终态 claim',
          { details: { claimIndex: index, queueItemKey: claim.queueItemKey } }
        );
      }
      if (activeExecutionSlots.has(executionSlot)) {
        fail(
          'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
          '同 executionId/slot 存在多个非终态 claim',
          { details: { claimIndex: index } }
        );
      }
      activeQueueItems.add(claim.queueItemKey);
      activeExecutionSlots.add(executionSlot);
    }
  }
  const replacementInbound = new Map();
  for (let claimIndex = 0; claimIndex < claims.length; claimIndex += 1) {
    const claim = claims[claimIndex];
    for (let dispositionIndex = 0;
      dispositionIndex < claim.integrityDispositions.length;
      dispositionIndex += 1) {
      const disposition = claim.integrityDispositions[dispositionIndex];
      if (disposition.action === 'discard_quarantined_result'
        && claim.state.overlay !== 'retired') {
        fail(
          'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
          'discard disposition 的旧 claim 必须已退休',
          { details: { claimIndex, dispositionIndex } }
        );
      }
      if (disposition.replacementFence === null) continue;
      const replacementIndex = claims.findIndex(({ fence }) => (
        fence.claimId === disposition.replacementFence.claimId
      ));
      const replacement = replacementIndex < 0 ? null : claims[replacementIndex];
      if (replacement === null
        || replacementIndex <= claimIndex
        || !CLAIM_FENCE_FIELDS.every((field) => (
          replacement.fence[field] === disposition.replacementFence[field]
        ))
        || replacement.queueItemKey !== claim.queueItemKey
        || replacement.createdAt !== disposition.resolvedAt
        || replacement.fence.fenceEpoch <= claim.fence.fenceEpoch
        || replacement.replacementOf === null
        || replacement.replacementOf.blockId !== disposition.blockId
        || !CLAIM_FENCE_FIELDS.every((field) => (
          replacement.replacementOf.fence[field] === claim.fence[field]
        ))) {
        fail(
          'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
          'discard/requeue disposition 未绑定同一原子事务建立的后继 claim',
          { details: { claimIndex, dispositionIndex } }
        );
      }
      const replacementKey = disposition.replacementFence.claimId;
      if (replacementInbound.has(replacementKey)) {
        fail(
          'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
          '一个 replacement claim 不能同时属于多个 integrity disposition',
          { details: { claimIndex, dispositionIndex, replacementKey } }
        );
      }
      replacementInbound.set(replacementKey, { claimIndex, dispositionIndex });
    }
  }
  for (let claimIndex = 0; claimIndex < claims.length; claimIndex += 1) {
    const claim = claims[claimIndex];
    if (claim.replacementOf !== null
      && !replacementInbound.has(claim.fence.claimId)) {
      fail(
        'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
        'replacementOf 必须具有唯一且双向匹配的 inbound disposition',
        { details: { claimIndex } }
      );
    }
  }
  const normalized = {
    version: IMAGEGEN_PROJECT_CLAIM_JOURNAL_VERSION,
    ...scope,
    createdAt,
    updatedAt,
    claims
  };
  const byteLength = Buffer.byteLength(JSON.stringify(normalized), 'utf8');
  if (byteLength > MAX_JOURNAL_BYTES) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
      'project claim journal 超出总大小上限',
      { details: { byteLength, maximumBytes: MAX_JOURNAL_BYTES } }
    );
  }
  return deepFreeze(normalized);
};

export const normalizeImagegenProjectClaimJournalV1 = (value, expectedScope = null) => (
  normalizeStoredJournal(
    value,
    expectedScope === null ? null : normalizeScope(expectedScope)
  )
);

const canonicalJson = (value) => JSON.stringify(value);

const immutableInputMatches = (claim, input) => claim.queueItemKey === input.queueItemKey
  && claim.promptSha256 === input.promptSha256
  && canonicalJson(claim.sourceImageFingerprint) === canonicalJson(input.sourceImageFingerprint)
  && canonicalJson(claim.referenceFingerprints) === canonicalJson(input.referenceFingerprints);

const initialClaimRecord = (input, timestamp, replacementOf = null) => ({
  queueItemKey: input.queueItemKey,
  fence: input.fence,
  state: initialClaimFenceStateV1(),
  promptSha256: input.promptSha256,
  sourceImageFingerprint: input.sourceImageFingerprint,
  referenceFingerprints: input.referenceFingerprints,
  createdAt: timestamp,
  updatedAt: timestamp,
  overlayDiagnostic: null,
  integrityBlockId: null,
  phaseEvidence: [],
  integrityDispositions: [],
  replacementOf
});

const normalizeInitialization = (input) => {
  assertExactRecord(
    input,
    INITIALIZE_KEYS,
    'initializeClaim input',
    'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INPUT_INVALID'
  );
  return deepFreeze({
    queueItemKey: safeText(input.queueItemKey, 'queueItemKey', 2048),
    fence: normalizeFence(input.fence),
    promptSha256: normalizePromptSha256(input.promptSha256),
    sourceImageFingerprint: normalizeFingerprint(
      input.sourceImageFingerprint,
      'sourceImageFingerprint',
      { nullable: true }
    ),
    referenceFingerprints: normalizeReferenceFingerprints(input.referenceFingerprints)
  });
};

const normalizeRecheckIntegrity = (input) => {
  assertExactRecord(
    input,
    RECHECK_INTEGRITY_KEYS,
    'resolveIntegrityBlock input',
    'IMAGEGEN_PROJECT_CLAIM_INTEGRITY_RESOLUTION_INVALID'
  );
  if (input.action !== 'recheck_quarantined_result'
    || typeof input.expectedBlockId !== 'string'
    || !SHA256.test(input.expectedBlockId)
    || typeof input.evidenceFingerprint !== 'string'
    || !SHA256.test(input.evidenceFingerprint)) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_INTEGRITY_RESOLUTION_INVALID',
      '完整性解阻必须是 recheck_quarantined_result 并携带证据 SHA-256'
    );
  }
  return deepFreeze({
    action: input.action,
    expectedBlockId: input.expectedBlockId,
    evidenceFingerprint: input.evidenceFingerprint,
    evidenceSummary: normalizeBoundedJson(
      input.evidenceSummary,
      'resolveIntegrityBlock.evidenceSummary',
      IMAGEGEN_PROJECT_CLAIM_JOURNAL_MAX_PHASE_EVIDENCE_BYTES
    )
  });
};

const normalizeDiscardIntegrity = (input) => {
  assertExactRecord(
    input,
    DISCARD_INTEGRITY_KEYS,
    'discardIntegrityBlock input',
    'IMAGEGEN_PROJECT_CLAIM_INTEGRITY_DISPOSITION_INVALID'
  );
  if (input.action !== 'discard_quarantined_result' || typeof input.requeue !== 'boolean') {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_INTEGRITY_DISPOSITION_INVALID',
      '完整性放弃动作必须是 discard_quarantined_result 并显式指定 requeue'
    );
  }
  if (typeof input.expectedBlockId !== 'string' || !SHA256.test(input.expectedBlockId)) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_INTEGRITY_DISPOSITION_INVALID',
      '完整性放弃动作必须绑定当前 integrity blockId'
    );
  }
  const replacement = input.replacement === null
    ? null
    : normalizeInitialization(input.replacement);
  if ((input.requeue && replacement === null) || (!input.requeue && replacement !== null)) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_INTEGRITY_DISPOSITION_INVALID',
      'requeue=true 必须携带 replacement；requeue=false 时 replacement 必须为 null'
    );
  }
  return deepFreeze({
    action: input.action,
    expectedBlockId: input.expectedBlockId,
    requeue: input.requeue,
    retirementDiagnostic: normalizeDiagnostic(
      input.retirementDiagnostic,
      'retirementDiagnostic'
    ),
    evidenceSummary: normalizeBoundedJson(
      input.evidenceSummary,
      'discardIntegrityBlock.evidenceSummary',
      IMAGEGEN_PROJECT_CLAIM_JOURNAL_MAX_PHASE_EVIDENCE_BYTES
    ),
    replacement
  });
};

const assertScopeFence = (scope, fence) => {
  if (fence.projectId !== scope.projectId || fence.lane !== scope.lane) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_JOURNAL_SCOPE_CONFLICT',
      'expected fence 不属于该 project/lane journal',
      {
        details: {
          expectedProjectId: scope.projectId,
          expectedLane: scope.lane,
          observedProjectId: fence.projectId,
          observedLane: fence.lane
        }
      }
    );
  }
};

const readJournalFile = async (journalFile, scope) => {
  let handle = null;
  try {
    handle = await open(journalFile, 'r');
  } catch (cause) {
    if (cause?.code === 'ENOENT') return null;
    fail(
      'IMAGEGEN_PROJECT_CLAIM_JOURNAL_READ_FAILED',
      '无法读取 project claim journal',
      { cause }
    );
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size < 2 || info.size > MAX_JOURNAL_BYTES) {
      fail(
        'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
        'project claim journal 不是有界普通 JSON 文件',
        { details: { byteLength: info.size } }
      );
    }
    const text = await handle.readFile('utf8');
    if (Buffer.byteLength(text, 'utf8') > MAX_JOURNAL_BYTES) {
      fail(
        'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
        'project claim journal 超出大小上限'
      );
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (cause) {
      fail(
        'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
        'project claim journal JSON 已损坏',
        { cause }
      );
    }
    try {
      return normalizeStoredJournal(parsed, scope);
    } catch (cause) {
      if (cause instanceof ImagegenProjectClaimJournalError
        && [
          'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
          'IMAGEGEN_PROJECT_CLAIM_JOURNAL_SCOPE_CONFLICT'
        ].includes(cause.code)) throw cause;
      fail(
        'IMAGEGEN_PROJECT_CLAIM_JOURNAL_INVALID',
        'project claim journal 的持久化字段不符合 strict version 1 schema',
        { cause }
      );
    }
  } finally {
    await handle.close().catch(() => {});
  }
};

const wait = (milliseconds) => new Promise((resolveWait) => {
  setTimeout(resolveWait, milliseconds);
});

const syncJournalDirectoryBestEffort = async (
  directory,
  { platform = process.platform, openImpl = open } = {}
) => {
  // Opening a directory handle can block child renames on Windows, where
  // directory fsync is not a supported durability primitive.
  if (platform === 'win32') return false;
  let handle = null;
  try {
    handle = await openImpl(directory, 'r');
    await handle.sync();
    return true;
  } catch (error) {
    if (DIRECTORY_SYNC_UNSUPPORTED_CODES.has(error?.code)) return false;
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
};

const withJournalFileLock = async (
  journalFile,
  operation,
  {
    releasePipelineLockImpl = releasePipelineLock,
    lockReleaseNow = Date.now,
    lockReleaseWaitImpl = wait
  } = {}
) => {
  const lockPath = `${journalFile}.lock`;
  let acquired = null;
  let lastBusy = null;
  for (let attempt = 0; attempt < LOCK_RETRY_LIMIT; attempt += 1) {
    try {
      acquired = await acquirePipelineLock(lockPath, {
        kind: 'imagegen_project_claim_journal',
        key: parse(journalFile).base,
        leaseMode: 'transient'
      }, { checkTransaction: false });
      break;
    } catch (error) {
      if (error?.code !== 'PIPELINE_LOCKED') throw error;
      lastBusy = error;
      await wait(LOCK_RETRY_DELAY_MS);
    }
  }
  if (acquired === null) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_JOURNAL_BUSY',
      'project claim journal transaction lock 获取超时',
      { cause: lastBusy }
    );
  }
  const releaseExpected = Object.freeze({ token: acquired.token });
  let lastReleaseBusy = null;
  let releaseAttempts = 0;
  try {
    return await operation();
  } finally {
    let releaseDeadline = null;
    for (let attempt = 0; attempt < LOCK_RELEASE_RETRY_LIMIT; attempt += 1) {
      if (releaseDeadline !== null && lockReleaseNow() >= releaseDeadline) break;
      releaseAttempts = attempt + 1;
      try {
        await releasePipelineLockImpl(lockPath, releaseExpected);
        lastReleaseBusy = null;
        break;
      } catch (error) {
        // A missing or mismatched target on retry is not typed proof that this
        // token released it, so only pre-unlink mutation-guard busy is retryable.
        if (error?.code !== 'PIPELINE_LOCKED') throw error;
        lastReleaseBusy = error;
        releaseDeadline ??= lockReleaseNow() + LOCK_RELEASE_RETRY_WINDOW_MS;
        const remainingMilliseconds = releaseDeadline - lockReleaseNow();
        if (releaseAttempts >= LOCK_RELEASE_RETRY_LIMIT || remainingMilliseconds <= 0) break;
        await lockReleaseWaitImpl(Math.min(
          LOCK_RELEASE_RETRY_BASE_DELAY_MS * releaseAttempts,
          remainingMilliseconds
        ));
      }
    }
    if (lastReleaseBusy !== null) {
      fail(
        'IMAGEGEN_PROJECT_CLAIM_JOURNAL_RELEASE_UNCERTAIN',
        'project claim journal 已提交，但 transaction lock 释放仍繁忙；必须按权威文件对账',
        {
          cause: lastReleaseBusy,
          details: {
            attempts: releaseAttempts,
            retryWindowMs: LOCK_RELEASE_RETRY_WINDOW_MS,
            targetPathSha256: createHash('sha256').update(lockPath).digest('hex'),
            tokenSha256: createHash('sha256').update(acquired.token).digest('hex')
          }
        }
      );
    }
  }
};

const withTargetOperation = (target, operation) => {
  const previous = targetOperations.get(target) ?? Promise.resolve();
  const result = previous.then(operation, operation);
  const tail = result.then(() => undefined, () => undefined);
  targetOperations.set(target, tail);
  return result.finally(() => {
    if (targetOperations.get(target) === tail) targetOperations.delete(target);
  });
};

const locateClaim = (journal, expectedFence) => {
  let index = journal.claims.findIndex(({ fence }) => (
    fence.claimId === expectedFence.claimId
  ));
  if (index < 0) {
    const fieldsOtherThanClaimId = CLAIM_FENCE_FIELDS.filter((field) => field !== 'claimId');
    index = journal.claims.findIndex(({ fence }) => fieldsOtherThanClaimId.every((field) => (
      fence[field] === expectedFence[field]
    )));
  }
  if (index < 0) {
    fail(
      'CLAIM_RETIRED',
      'expected claimId 不存在于权威 project claim journal',
      { details: { claimId: expectedFence.claimId, mismatchedFields: ['claimId'] } }
    );
  }
  // Both sides were normalized independently. Never derive `expected` from
  // the currently observed claim: doing so would erase the eight-field CAS.
  assertClaimFenceV1({ expected: expectedFence, observed: journal.claims[index].fence });
  return { index, claim: journal.claims[index] };
};

const withUpdatedClaim = (journal, index, claim, updatedAt) => ({
  ...journal,
  updatedAt,
  claims: journal.claims.map((entry, claimIndex) => (
    claimIndex === index ? claim : entry
  ))
});

const assertDiagnosticChronology = (diagnostic, claim, transactionAt) => {
  if (Date.parse(diagnostic.observedAt) < Date.parse(claim.updatedAt)
    || Date.parse(diagnostic.observedAt) > Date.parse(transactionAt)) {
    fail(
      'IMAGEGEN_PROJECT_CLAIM_DIAGNOSTIC_INVALID',
      'diagnostic.observedAt 必须位于 claim 上次更新与本次事务时间之间'
    );
  }
};

/**
 * Project-local Claim Journal v1.
 *
 * This is the transactional authority for ClaimFenceV1 and its monotonic
 * state only. It intentionally does not publish formal images or receipts.
 */
export const createImagegenProjectClaimJournal = ({
  journalFile,
  projectId,
  projectRootIdentity,
  lane,
  now = () => new Date(),
  verifyIntegrityResolutionVerdict = null,
  syncDirectoryImpl = syncJournalDirectoryBestEffort,
  writeJsonFileAtomicImpl = writeJsonFileAtomic,
  releasePipelineLockImpl = releasePipelineLock,
  lockReleaseNow = Date.now,
  lockReleaseWaitImpl = wait
} = {}) => {
  const target = canonicalNonRootFile(journalFile, 'journalFile');
  const scope = normalizeScope({ projectId, projectRootIdentity, lane });
  if (typeof now !== 'function'
    || !(verifyIntegrityResolutionVerdict === null
      || typeof verifyIntegrityResolutionVerdict === 'function')
    || typeof syncDirectoryImpl !== 'function'
    || typeof writeJsonFileAtomicImpl !== 'function'
    || typeof releasePipelineLockImpl !== 'function'
    || typeof lockReleaseNow !== 'function'
    || typeof lockReleaseWaitImpl !== 'function') {
    throw new TypeError('Claim Journal dependencies are invalid');
  }

  const withFileLock = (operation) => withJournalFileLock(target, operation, {
    releasePipelineLockImpl,
    lockReleaseNow,
    lockReleaseWaitImpl
  });

  const persistJournal = async (journal) => {
    await writeJsonFileAtomicImpl(target, journal);
    try {
      await syncDirectoryImpl(dirname(target));
    } catch (cause) {
      fail(
        'IMAGEGEN_PROJECT_CLAIM_JOURNAL_DURABILITY_UNCERTAIN',
        'journal rename 已完成但目录持久化屏障失败；必须重新读取权威文件再决定后续动作',
        { cause }
      );
    }
  };

  const list = () => withTargetOperation(target, async () => {
    const journal = await readJournalFile(target, scope);
    return journal === null ? Object.freeze([]) : cloneFrozen(journal.claims);
  });

  const inspect = (expectedFence) => {
    const expected = normalizeFence(expectedFence);
    assertScopeFence(scope, expected);
    return withTargetOperation(target, async () => {
      const journal = await readJournalFile(target, scope);
      if (journal === null) return null;
      return cloneFrozen(locateClaim(journal, expected).claim);
    });
  };

  const initializeClaim = (input) => {
    const normalized = normalizeInitialization(input);
    assertScopeFence(scope, normalized.fence);
    return withTargetOperation(target, () => withFileLock(async () => {
      const existingJournal = await readJournalFile(target, scope);
      if (existingJournal !== null) {
        const sameClaimIndex = existingJournal.claims.findIndex(({ fence }) => (
          fence.claimId === normalized.fence.claimId
        ));
        if (sameClaimIndex >= 0) {
          const existing = existingJournal.claims[sameClaimIndex];
          let sameFence = false;
          try {
            assertClaimFenceV1({ expected: normalized.fence, observed: existing.fence });
            sameFence = true;
          } catch {
            sameFence = false;
          }
          if (!sameFence || !immutableInputMatches(existing, normalized)) {
            fail(
              'IMAGEGEN_PROJECT_CLAIM_INITIALIZATION_CONFLICT',
              'claimId 已存在且 fence 或不可变输入不同'
            );
          }
          return cloneFrozen(existing);
        }
        if (existingJournal.claims.some(({ fence }) => fence.nonce === normalized.fence.nonce)) {
          fail(
            'IMAGEGEN_PROJECT_CLAIM_INITIALIZATION_CONFLICT',
            'nonce 已被其他 claim 使用'
          );
        }
        const activeQueueClaim = existingJournal.claims.find((claim) => (
          !isTerminal(claim) && claim.queueItemKey === normalized.queueItemKey
        ));
        if (activeQueueClaim) {
          fail(
            'IMAGEGEN_PROJECT_CLAIM_QUEUE_ITEM_BUSY',
            '同 queueItemKey 已有非终态 claim',
            { details: { activeClaimId: activeQueueClaim.fence.claimId } }
          );
        }
        const activeSlotClaim = existingJournal.claims.find((claim) => (
          !isTerminal(claim)
          && claim.fence.executionId === normalized.fence.executionId
          && claim.fence.slot === normalized.fence.slot
        ));
        if (activeSlotClaim) {
          fail(
            'IMAGEGEN_PROJECT_CLAIM_EXECUTION_SLOT_BUSY',
            '同 executionId/slot 已有非终态 claim',
            { details: { activeClaimId: activeSlotClaim.fence.claimId } }
          );
        }
      }

      const timestamp = currentTimestamp(now, existingJournal?.updatedAt ?? null);
      const claim = initialClaimRecord(normalized, timestamp);
      const candidate = existingJournal === null
        ? {
            version: IMAGEGEN_PROJECT_CLAIM_JOURNAL_VERSION,
            ...scope,
            createdAt: timestamp,
            updatedAt: timestamp,
            claims: [claim]
          }
        : {
            ...existingJournal,
            updatedAt: timestamp,
            claims: [...existingJournal.claims, claim]
          };
      const journal = normalizeStoredJournal(candidate, scope);
      await persistJournal(journal);
      return cloneFrozen(journal.claims.at(-1));
    }));
  };

  const mutateExisting = (expectedFence, operation) => {
    const expected = normalizeFence(expectedFence);
    return withTargetOperation(target, () => withFileLock(async () => {
      const journal = await readJournalFile(target, scope);
      if (journal === null) {
        fail(
          'CLAIM_RETIRED',
          'project claim journal 尚未建立，expected claim 没有写入资格',
          { details: { claimId: expected.claimId, mismatchedFields: CLAIM_FENCE_FIELDS } }
        );
      }
      const located = locateClaim(journal, expected);
      const outcome = await operation({ ...located, journal });
      if (!outcome.changed) return cloneFrozen(outcome.claim);
      const normalizedJournal = normalizeStoredJournal(outcome.journal, scope);
      await persistJournal(normalizedJournal);
      return cloneFrozen(normalizedJournal.claims[located.index]);
    }));
  };

  const advanceStable = (expectedFence, nextStableState, evidenceSummary) => (
    mutateExisting(expectedFence, ({ journal, index, claim }) => {
      const summary = normalizeBoundedJson(
        evidenceSummary,
        'evidenceSummary',
        IMAGEGEN_PROJECT_CLAIM_JOURNAL_MAX_PHASE_EVIDENCE_BYTES
      );
      if (nextStableState === claim.state.stableState) {
        const rank = CLAIM_STABLE_STATE_RANK[claim.state.stableState];
        if (rank > 0) {
          const recorded = claim.phaseEvidence.at(-1);
          if (canonicalJson(recorded.evidenceSummary) !== canonicalJson(summary)) {
            fail(
              'IMAGEGEN_PROJECT_CLAIM_PHASE_EVIDENCE_CONFLICT',
              '同 stableState 的 phase evidence 不可替换'
            );
          }
        }
        return { changed: false, claim };
      }
      const state = advanceClaimFenceStableStateV1(claim.state, nextStableState);
      const timestamp = currentTimestamp(now, journal.updatedAt);
      const updatedClaim = {
        ...claim,
        state,
        updatedAt: timestamp,
        phaseEvidence: [
          ...claim.phaseEvidence,
          {
            stableState: state.stableState,
            evidenceSummary: summary,
            observedAt: timestamp
          }
        ]
      };
      return {
        changed: true,
        claim: updatedClaim,
        journal: withUpdatedClaim(journal, index, updatedClaim, timestamp)
      };
    })
  );

  const advanceStableSequence = (expectedFence, entries) => {
    if (!Array.isArray(entries) || entries.length === 0) {
      throw new TypeError('stable phase sequence must be a non-empty array');
    }
    const normalizedEntries = entries.map((entry, index) => {
      if (!isRecord(entry)) {
        throw new TypeError(`stable phase sequence entry ${index} is invalid`);
      }
      const ownKeys = Reflect.ownKeys(entry);
      const descriptors = Object.getOwnPropertyDescriptors(entry);
      const stateDescriptor = descriptors.state;
      const evidenceDescriptor = descriptors.evidenceSummary;
      if (ownKeys.length !== 2
        || ownKeys.some((key) => typeof key !== 'string')
        || !stateDescriptor?.enumerable || !Object.hasOwn(stateDescriptor, 'value')
        || !evidenceDescriptor?.enumerable || !Object.hasOwn(evidenceDescriptor, 'value')
        || typeof stateDescriptor.value !== 'string'
        || !Object.hasOwn(CLAIM_STABLE_STATE_RANK, stateDescriptor.value)) {
        throw new TypeError(`stable phase sequence entry ${index} is invalid`);
      }
      return Object.freeze({
        state: stateDescriptor.value,
        evidenceSummary: normalizeBoundedJson(
          evidenceDescriptor.value,
          `stable phase sequence entry ${index}.evidenceSummary`,
          IMAGEGEN_PROJECT_CLAIM_JOURNAL_MAX_PHASE_EVIDENCE_BYTES
        )
      });
    });
    for (let index = 0; index < normalizedEntries.length; index += 1) {
      const rank = CLAIM_STABLE_STATE_RANK[normalizedEntries[index].state];
      const previousRank = index === 0
        ? 0
        : CLAIM_STABLE_STATE_RANK[normalizedEntries[index - 1].state];
      if (rank === 0 || rank <= previousRank) {
        throw new TypeError('stable phase sequence states must be strictly increasing');
      }
    }
    return mutateExisting(expectedFence, ({ journal, index, claim }) => {
      let currentClaim = claim;
      let currentJournal = journal;
      let changed = false;
      for (const entry of normalizedEntries) {
        const requestedRank = CLAIM_STABLE_STATE_RANK[entry.state];
        const currentRank = CLAIM_STABLE_STATE_RANK[currentClaim.state.stableState];
        if (requestedRank <= currentRank) {
          const recorded = currentClaim.phaseEvidence[requestedRank - 1];
          if (!recorded || recorded.stableState !== entry.state
            || canonicalJson(recorded.evidenceSummary)
              !== canonicalJson(entry.evidenceSummary)) {
            fail(
              'IMAGEGEN_PROJECT_CLAIM_PHASE_EVIDENCE_CONFLICT',
              'stable phase sequence replay cannot replace immutable evidence'
            );
          }
          continue;
        }
        if (requestedRank !== currentRank + 1) {
          fail(
            'IMAGEGEN_PROJECT_CLAIM_STABLE_SEQUENCE_INVALID',
            'stable phase sequence must advance contiguously'
          );
        }
        const state = advanceClaimFenceStableStateV1(currentClaim.state, entry.state);
        const timestamp = currentTimestamp(now, currentJournal.updatedAt);
        currentClaim = {
          ...currentClaim,
          state,
          updatedAt: timestamp,
          phaseEvidence: [
            ...currentClaim.phaseEvidence,
            {
              stableState: state.stableState,
              evidenceSummary: entry.evidenceSummary,
              observedAt: timestamp
            }
          ]
        };
        currentJournal = withUpdatedClaim(currentJournal, index, currentClaim, timestamp);
        changed = true;
      }
      return {
        changed,
        claim: currentClaim,
        journal: currentJournal
      };
    });
  };

  const applyOverlay = (expectedFence, overlay, diagnostic) => (
    mutateExisting(expectedFence, ({ journal, index, claim }) => {
      if (overlay === 'retired') {
        fail(
          'IMAGEGEN_PROJECT_CLAIM_OVERLAY_INVALID',
          'retired 必须通过 retire API 明确提交'
        );
      }
      const normalizedDiagnostic = normalizeDiagnostic(diagnostic);
      if (claim.state.overlay === overlay) {
        if (canonicalJson(claim.overlayDiagnostic) !== canonicalJson(normalizedDiagnostic)) {
          fail(
            'IMAGEGEN_PROJECT_CLAIM_DIAGNOSTIC_CONFLICT',
            '同 overlay 的 diagnostic 不可替换'
          );
        }
        return { changed: false, claim };
      }
      const state = applyClaimFenceOverlayV1(claim.state, overlay);
      const timestamp = currentTimestamp(now, journal.updatedAt);
      assertDiagnosticChronology(normalizedDiagnostic, claim, timestamp);
      const updatedClaim = {
        ...claim,
        state,
        updatedAt: timestamp,
        overlayDiagnostic: normalizedDiagnostic,
        integrityBlockId: overlay === 'integrity_blocked'
          ? deriveIntegrityBlockId({
              fence: claim.fence,
              diagnostic: normalizedDiagnostic,
              ordinal: claim.integrityDispositions.length
            })
          : null
      };
      return {
        changed: true,
        claim: updatedClaim,
        journal: withUpdatedClaim(journal, index, updatedClaim, timestamp)
      };
    })
  );

  const clearRecoverableOverlay = (expectedFence) => mutateExisting(
    expectedFence,
    ({ journal, index, claim }) => {
      if (claim.state.overlay === null) return { changed: false, claim };
      if (!RECOVERABLE_OVERLAYS.has(claim.state.overlay)) {
        fail(
          'IMAGEGEN_PROJECT_CLAIM_OVERLAY_CLEAR_FORBIDDEN',
          '只能清除 retry_wait 或 environment_blocked；integrity/failed/retired 必须显式收尾'
        );
      }
      const state = clearClaimFenceOverlayV1(claim.state);
      const timestamp = currentTimestamp(now, journal.updatedAt);
      const updatedClaim = {
        ...claim,
        state,
        updatedAt: timestamp,
        overlayDiagnostic: null,
        integrityBlockId: null
      };
      return {
        changed: true,
        claim: updatedClaim,
        journal: withUpdatedClaim(journal, index, updatedClaim, timestamp)
      };
    }
  );

  const resolveIntegrityBlock = (expectedFence, resolution) => {
    if (verifyIntegrityResolutionVerdict === null) {
      fail(
        'IMAGEGEN_PROJECT_CLAIM_INTEGRITY_VERDICT_REQUIRED',
        '完整性解阻只能接受服务端 evidence resolver 产生的内部 verdict'
      );
    }
    let verifiedResolution;
    try {
      verifiedResolution = verifyIntegrityResolutionVerdict(resolution);
    } catch (cause) {
      fail(
        'IMAGEGEN_PROJECT_CLAIM_INTEGRITY_VERDICT_INVALID',
        '完整性解阻 verdict 不具有受信 provenance',
        { cause }
      );
    }
    const normalizedResolution = normalizeRecheckIntegrity(verifiedResolution);
    return mutateExisting(expectedFence, ({ journal, index, claim }) => {
      const lastDisposition = claim.integrityDispositions.at(-1) ?? null;
      if (claim.state.overlay !== 'integrity_blocked') {
        if (lastDisposition?.action === normalizedResolution.action
          && lastDisposition.blockId === normalizedResolution.expectedBlockId
          && lastDisposition.requeue === false
          && lastDisposition.replacementFence === null
          && lastDisposition.evidenceFingerprint === normalizedResolution.evidenceFingerprint
          && canonicalJson(lastDisposition.evidenceSummary)
            === canonicalJson(normalizedResolution.evidenceSummary)) {
          return { changed: false, claim };
        }
        fail(
          'IMAGEGEN_PROJECT_CLAIM_INTEGRITY_RESOLUTION_INVALID',
          '只有当前 integrity_blocked claim 可以通过证据复检解除阻断'
        );
      }
      if (claim.integrityBlockId !== normalizedResolution.expectedBlockId) {
        fail(
          'CLAIM_INTEGRITY_BLOCK_RETIRED',
          'expected integrity block 已被解决或替换，旧证据不得处理新的阻断',
          {
            details: {
              expectedBlockId: normalizedResolution.expectedBlockId,
              observedBlockId: claim.integrityBlockId
            }
          }
        );
      }
      if (claim.integrityDispositions.length >= MAX_INTEGRITY_DISPOSITIONS) {
        fail(
          'IMAGEGEN_PROJECT_CLAIM_INTEGRITY_HISTORY_FULL',
          'claim 完整性处置历史已满，必须人工迁移后再处理'
        );
      }
      const state = clearClaimFenceOverlayV1(claim.state);
      const timestamp = currentTimestamp(now, journal.updatedAt);
      const disposition = {
        action: normalizedResolution.action,
        blockId: claim.integrityBlockId,
        blockedDiagnostic: claim.overlayDiagnostic,
        evidenceFingerprint: normalizedResolution.evidenceFingerprint,
        evidenceSummary: normalizedResolution.evidenceSummary,
        requeue: false,
        replacementFence: null,
        resolvedAt: timestamp
      };
      const updatedClaim = {
        ...claim,
        state,
        updatedAt: timestamp,
        overlayDiagnostic: null,
        integrityBlockId: null,
        integrityDispositions: [...claim.integrityDispositions, disposition]
      };
      return {
        changed: true,
        claim: updatedClaim,
        journal: withUpdatedClaim(journal, index, updatedClaim, timestamp)
      };
    });
  };

  const discardIntegrityBlock = (expectedFence, input) => {
    const expected = normalizeFence(expectedFence);
    const discard = normalizeDiscardIntegrity(input);
    if (discard.replacement !== null) {
      assertScopeFence(scope, discard.replacement.fence);
    }
    return withTargetOperation(target, () => withFileLock(async () => {
      const journal = await readJournalFile(target, scope);
      if (journal === null) {
        fail(
          'CLAIM_RETIRED',
          'project claim journal 尚未建立，expected claim 没有写入资格',
          { details: { claimId: expected.claimId, mismatchedFields: CLAIM_FENCE_FIELDS } }
        );
      }
      const { index, claim } = locateClaim(journal, expected);
      const lastDisposition = claim.integrityDispositions.at(-1) ?? null;
      const replayMatches = claim.state.overlay === 'retired'
        && lastDisposition?.action === discard.action
        && lastDisposition.blockId === discard.expectedBlockId
        && lastDisposition.requeue === discard.requeue
        && canonicalJson(lastDisposition.evidenceSummary)
          === canonicalJson(discard.evidenceSummary)
        && canonicalJson(claim.overlayDiagnostic)
          === canonicalJson(discard.retirementDiagnostic)
        && ((discard.replacement === null && lastDisposition.replacementFence === null)
          || (discard.replacement !== null
            && lastDisposition.replacementFence !== null
            && CLAIM_FENCE_FIELDS.every((field) => (
              discard.replacement.fence[field] === lastDisposition.replacementFence[field]
            ))));
      if (replayMatches) {
        const replacementClaim = lastDisposition.replacementFence === null
          ? null
          : journal.claims.find(({ fence }) => (
            fence.claimId === lastDisposition.replacementFence.claimId
          )) ?? null;
        if (replacementClaim !== null
          && !immutableInputMatches(replacementClaim, discard.replacement)) {
          fail(
            'IMAGEGEN_PROJECT_CLAIM_INTEGRITY_DISPOSITION_CONFLICT',
            '已登记 replacement 的不可变输入与重放请求冲突'
          );
        }
        return cloneFrozen({ retiredClaim: claim, replacementClaim });
      }
      if (claim.state.overlay !== 'integrity_blocked') {
        fail(
          claim.state.overlay === 'retired'
            ? 'CLAIM_RETIRED'
            : 'IMAGEGEN_PROJECT_CLAIM_INTEGRITY_DISPOSITION_INVALID',
          '只有当前 integrity_blocked claim 可以被明确放弃'
        );
      }
      if (claim.integrityBlockId !== discard.expectedBlockId) {
        fail(
          'CLAIM_INTEGRITY_BLOCK_RETIRED',
          'expected integrity block 已被解决或替换，旧确认不得处理新的阻断',
          {
            details: {
              expectedBlockId: discard.expectedBlockId,
              observedBlockId: claim.integrityBlockId
            }
          }
        );
      }
      if (claim.integrityDispositions.length >= MAX_INTEGRITY_DISPOSITIONS) {
        fail(
          'IMAGEGEN_PROJECT_CLAIM_INTEGRITY_HISTORY_FULL',
          'claim 完整性处置历史已满，必须人工迁移后再处理'
        );
      }

      const replacement = discard.replacement;
      if (replacement !== null) {
        if (replacement.queueItemKey !== claim.queueItemKey
          || replacement.fence.fenceEpoch <= claim.fence.fenceEpoch
          || replacement.fence.claimId === claim.fence.claimId
          || replacement.fence.nonce === claim.fence.nonce) {
          fail(
            'IMAGEGEN_PROJECT_CLAIM_REPLACEMENT_INVALID',
            '定向重试必须绑定同一 queueItemKey、更新 fenceEpoch，并使用新的 claimId/nonce'
          );
        }
        if (journal.claims.some(({ fence }) => (
          fence.claimId === replacement.fence.claimId
          || fence.nonce === replacement.fence.nonce
        ))) {
          fail(
            'IMAGEGEN_PROJECT_CLAIM_INITIALIZATION_CONFLICT',
            'replacement claimId 或 nonce 已被 journal 历史使用'
          );
        }
        const activeConflict = journal.claims.find((candidate, candidateIndex) => (
          candidateIndex !== index
          && !isTerminal(candidate)
          && (candidate.queueItemKey === replacement.queueItemKey
            || (candidate.fence.executionId === replacement.fence.executionId
              && candidate.fence.slot === replacement.fence.slot))
        ));
        if (activeConflict) {
          fail(
            'IMAGEGEN_PROJECT_CLAIM_REPLACEMENT_BUSY',
            'replacement queueItemKey 或 executionId/slot 已被其他非终态 claim 占用',
            { details: { activeClaimId: activeConflict.fence.claimId } }
          );
        }
      }

      // Publishing already carries a formal publish intent and cannot be
      // discarded or requeued. The shared contract rejects it before clock or
      // draft creation, so project-level conflict recovery remains fail closed.
      const retiredState = retireClaimFenceStateV1(claim.state);
      const timestamp = currentTimestamp(now, journal.updatedAt);
      assertDiagnosticChronology(discard.retirementDiagnostic, claim, timestamp);
      const disposition = {
        action: discard.action,
        blockId: claim.integrityBlockId,
        blockedDiagnostic: claim.overlayDiagnostic,
        evidenceFingerprint: null,
        evidenceSummary: discard.evidenceSummary,
        requeue: discard.requeue,
        replacementFence: replacement?.fence ?? null,
        resolvedAt: timestamp
      };
      const retiredClaim = {
        ...claim,
        state: retiredState,
        updatedAt: timestamp,
        overlayDiagnostic: discard.retirementDiagnostic,
        integrityBlockId: null,
        integrityDispositions: [...claim.integrityDispositions, disposition]
      };
      const replacementClaim = replacement === null
        ? null
        : initialClaimRecord(replacement, timestamp, {
            fence: claim.fence,
            blockId: claim.integrityBlockId
          });
      const candidate = {
        ...journal,
        updatedAt: timestamp,
        claims: [
          ...journal.claims.map((entry, claimIndex) => (
            claimIndex === index ? retiredClaim : entry
          )),
          ...(replacementClaim === null ? [] : [replacementClaim])
        ]
      };
      const normalizedJournal = normalizeStoredJournal(candidate, scope);
      await persistJournal(normalizedJournal);
      return cloneFrozen({
        retiredClaim: normalizedJournal.claims[index],
        replacementClaim: replacementClaim === null
          ? null
          : normalizedJournal.claims.at(-1)
      });
    }));
  };

  const migrateDirectedRetryRuntimeGeneration = (expectedFence, successorFence) => {
    const expected = normalizeFence(expectedFence);
    const replacementFence = normalizeFence(successorFence);
    if (replacementFence.projectId !== expected.projectId
      || replacementFence.lane !== expected.lane
      || replacementFence.executionId !== expected.executionId
      || replacementFence.slot !== expected.slot
      || replacementFence.claimId === expected.claimId
      || replacementFence.nonce === expected.nonce
      || replacementFence.fenceEpoch !== expected.fenceEpoch + 1
      || replacementFence.runtimeGeneration === expected.runtimeGeneration) {
      fail(
        'IMAGEGEN_PROJECT_CLAIM_RUNTIME_MIGRATION_INVALID',
        'runtime successor 必须保留项目/执行槽并使用新的 claimId、nonce、epoch 与 generation'
      );
    }
    return withTargetOperation(target, () => withFileLock(async () => {
      const journal = await readJournalFile(target, scope);
      if (journal === null) {
        fail('CLAIM_RETIRED', '定向重试 runtime 迁移缺少持久 claim journal');
      }
      const index = journal.claims.findIndex(({ fence }) => (
        fence.claimId === expected.claimId || fence.claimId === replacementFence.claimId
      ));
      if (index < 0) {
        fail('CLAIM_RETIRED', '定向重试 runtime 迁移缺少 replacement claim');
      }
      const claim = journal.claims[index];
      const matchesExpected = CLAIM_FENCE_FIELDS.every(
        (field) => claim.fence[field] === expected[field]
      );
      const matchesReplacement = CLAIM_FENCE_FIELDS.every(
        (field) => claim.fence[field] === replacementFence[field]
      );
      if (!matchesExpected && !matchesReplacement) {
        fail(
          'IMAGEGEN_PROJECT_CLAIM_RUNTIME_MIGRATION_CONFLICT',
          '定向重试 replacement fence 已被其他 runtime authority 改写'
        );
      }
      if (claim.state.stableState !== 'claimed' || claim.state.overlay !== null
        || claim.replacementOf === null || claim.phaseEvidence.length !== 0
        || claim.integrityDispositions.length !== 0) {
        fail(
          'IMAGEGEN_PROJECT_CLAIM_RUNTIME_MIGRATION_FORBIDDEN',
          '只有尚未派发的初始 replacement claim 可以迁移 runtimeGeneration'
        );
      }
      const parentIndex = journal.claims.findIndex(({ fence }) => (
        CLAIM_FENCE_FIELDS.every(
          (field) => fence[field] === claim.replacementOf.fence[field]
        )
      ));
      const parent = parentIndex < 0 ? null : journal.claims[parentIndex];
      const disposition = parent?.integrityDispositions?.at(-1) ?? null;
      if (parent?.state?.overlay !== 'retired'
        || disposition?.action !== 'discard_quarantined_result'
        || disposition.requeue !== true
        || disposition.replacementFence === null
        || !CLAIM_FENCE_FIELDS.every(
          (field) => disposition.replacementFence[field] === claim.fence[field]
        )) {
        fail(
          'IMAGEGEN_PROJECT_CLAIM_RUNTIME_MIGRATION_CONFLICT',
          '定向重试 replacement claim 已失去双向退休处置绑定'
        );
      }
      if (matchesReplacement) {
        return cloneFrozen({ retiredClaim: parent, replacementClaim: claim });
      }
      const timestamp = currentTimestamp(now, journal.updatedAt);
      const updatedReplacement = {
        ...claim,
        fence: replacementFence,
        updatedAt: timestamp
      };
      const updatedDisposition = {
        ...disposition,
        replacementFence
      };
      const updatedParent = {
        ...parent,
        updatedAt: timestamp,
        integrityDispositions: [
          ...parent.integrityDispositions.slice(0, -1),
          updatedDisposition
        ]
      };
      const candidate = {
        ...journal,
        updatedAt: timestamp,
        claims: journal.claims.map((entry, claimIndex) => (
          claimIndex === index
            ? updatedReplacement
            : claimIndex === parentIndex ? updatedParent : entry
        ))
      };
      const normalizedJournal = normalizeStoredJournal(candidate, scope);
      await persistJournal(normalizedJournal);
      return cloneFrozen({
        retiredClaim: normalizedJournal.claims[parentIndex],
        replacementClaim: normalizedJournal.claims[index]
      });
    }));
  };

  const retire = (expectedFence, diagnostic) => (
    mutateExisting(expectedFence, ({ journal, index, claim }) => {
      const normalizedDiagnostic = normalizeDiagnostic(diagnostic, 'retirementDiagnostic');
      if (claim.state.overlay === 'integrity_blocked') {
        fail(
          'IMAGEGEN_PROJECT_CLAIM_INTEGRITY_DISPOSITION_REQUIRED',
          'integrity_blocked claim 必须通过显式 discard 操作退休并保留冲突诊断'
        );
      }
      if (claim.state.overlay === 'retired') {
        if (canonicalJson(claim.overlayDiagnostic) !== canonicalJson(normalizedDiagnostic)) {
          fail(
            'CLAIM_RETIRED',
            'retired claim 的 diagnostic 不可替换'
          );
        }
        return { changed: false, claim };
      }
      // The underlying ClaimFenceV1 contract rejects publishing -> retired.
      // This call happens before the clock or draft is touched, so failure is
      // a true zero-write stale/CAS outcome.
      const state = retireClaimFenceStateV1(claim.state);
      const timestamp = currentTimestamp(now, journal.updatedAt);
      assertDiagnosticChronology(normalizedDiagnostic, claim, timestamp);
      const updatedClaim = {
        ...claim,
        state,
        updatedAt: timestamp,
        overlayDiagnostic: normalizedDiagnostic,
        integrityBlockId: null
      };
      return {
        changed: true,
        claim: updatedClaim,
        journal: withUpdatedClaim(journal, index, updatedClaim, timestamp)
      };
    })
  );

  return Object.freeze({
    initializeClaim,
    inspect,
    list,
    advanceStable,
    advanceStableSequence,
    applyOverlay,
    clearRecoverableOverlay,
    resolveIntegrityBlock,
    discardIntegrityBlock,
    migrateDirectedRetryRuntimeGeneration,
    retire,
    journalFile: target,
    projectId: scope.projectId,
    projectRootIdentity: scope.projectRootIdentity,
    lane: scope.lane
  });
};
