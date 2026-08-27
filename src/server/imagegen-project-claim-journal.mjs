import { open } from 'node:fs/promises';
import {
  isAbsolute,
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
const MAX_FINGERPRINT_BYTES = 64 * 1024;
const MAX_JSON_DEPTH = 16;
const MAX_JSON_NODES = 4096;
const MAX_JSON_STRING_BYTES = 32 * 1024;
const LOCK_RETRY_LIMIT = 200;
const LOCK_RETRY_DELAY_MS = 20;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const DATA_URI_BASE64 = /data:[^,]{0,256};base64,/iu;
const LONG_BASE64 = /^(?:[A-Za-z0-9+/]{4}){64,}(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;
const LONG_BASE64_URL = /^[A-Za-z0-9_-]{256,}={0,2}$/u;
const LANE_SET = new Set(CLAIM_FENCE_LANES);
const RECOVERABLE_OVERLAYS = new Set(['retry_wait', 'environment_blocked']);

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
  'phaseEvidence'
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
      if (keys.length !== expectedKeys.length + 1
        || keys.at(-1) !== 'length'
        || expectedKeys.some((key, index) => keys[index] !== key)) {
        fail(
          'IMAGEGEN_PROJECT_CLAIM_EVIDENCE_INVALID',
          `${label} 的 array 必须连续且无额外属性`,
          { details: { path } }
        );
      }
      const result = entry.map((item, index) => visit(item, depth + 1, `${path}[${index}]`));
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
    phaseEvidence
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
    return normalizeStoredJournal(parsed, scope);
  } finally {
    await handle.close().catch(() => {});
  }
};

const wait = (milliseconds) => new Promise((resolveWait) => {
  setTimeout(resolveWait, milliseconds);
});

const withJournalFileLock = async (journalFile, operation) => {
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
  try {
    return await operation();
  } finally {
    await releasePipelineLock(lockPath, { token: acquired.token });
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
  writeJsonFileAtomicImpl = writeJsonFileAtomic
} = {}) => {
  const target = canonicalNonRootFile(journalFile, 'journalFile');
  const scope = normalizeScope({ projectId, projectRootIdentity, lane });
  if (typeof now !== 'function' || typeof writeJsonFileAtomicImpl !== 'function') {
    throw new TypeError('Claim Journal dependencies are invalid');
  }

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
      const index = journal.claims.findIndex(({ fence }) => fence.claimId === expected.claimId);
      if (index < 0) return null;
      assertClaimFenceV1({ expected, observed: journal.claims[index].fence });
      return cloneFrozen(journal.claims[index]);
    });
  };

  const initializeClaim = (input) => {
    const normalized = normalizeInitialization(input);
    assertScopeFence(scope, normalized.fence);
    return withTargetOperation(target, () => withJournalFileLock(target, async () => {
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
      const claim = {
        queueItemKey: normalized.queueItemKey,
        fence: normalized.fence,
        state: initialClaimFenceStateV1(),
        promptSha256: normalized.promptSha256,
        sourceImageFingerprint: normalized.sourceImageFingerprint,
        referenceFingerprints: normalized.referenceFingerprints,
        createdAt: timestamp,
        updatedAt: timestamp,
        overlayDiagnostic: null,
        phaseEvidence: []
      };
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
      await writeJsonFileAtomicImpl(target, journal);
      return cloneFrozen(journal.claims.at(-1));
    }));
  };

  const mutateExisting = (expectedFence, operation) => {
    const expected = normalizeFence(expectedFence);
    return withTargetOperation(target, () => withJournalFileLock(target, async () => {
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
      await writeJsonFileAtomicImpl(target, normalizedJournal);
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
        overlayDiagnostic: normalizedDiagnostic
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
        overlayDiagnostic: null
      };
      return {
        changed: true,
        claim: updatedClaim,
        journal: withUpdatedClaim(journal, index, updatedClaim, timestamp)
      };
    }
  );

  const retire = (expectedFence, diagnostic) => (
    mutateExisting(expectedFence, ({ journal, index, claim }) => {
      const normalizedDiagnostic = normalizeDiagnostic(diagnostic, 'retirementDiagnostic');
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
        overlayDiagnostic: normalizedDiagnostic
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
    applyOverlay,
    clearRecoverableOverlay,
    retire,
    journalFile: target,
    projectId: scope.projectId,
    projectRootIdentity: scope.projectRootIdentity,
    lane: scope.lane
  });
};
