import { createHash } from 'node:crypto';
import { lstat, open, readFile, realpath } from 'node:fs/promises';
import {
  extname,
  isAbsolute,
  parse,
  relative,
  resolve,
  sep
} from 'node:path';

import {
  acquirePipelineLock,
  releasePipelineLock
} from '../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import {
  VERIFIED_CODEX_APP_SERVER_V0150_IMAGE_GENERATION_PROTOCOL,
  normalizeCodexAppServerV0150CollectorProducedImageGenerationEvidence
} from './codex-app-server/image-generation-evidence.mjs';
import { writeJsonFileAtomic } from './storage/atomic-json-file.mjs';

export const IMAGEGEN_INVOCATION_RECEIPT_VERSION = 1;
export const IMAGEGEN_INVOCATION_STABLE_STATES = Object.freeze([
  'claimed',
  'invocation_registered',
  'turn_started',
  'image_started',
  'image_recorded'
]);
export const IMAGEGEN_INVOCATION_EXCEPTION_STATES = Object.freeze([
  'retry_wait',
  'environment_blocked',
  'integrity_blocked',
  'failed_retryable',
  'retired'
]);

const STABLE_STATE_SET = new Set(IMAGEGEN_INVOCATION_STABLE_STATES);
const EXCEPTION_STATE_SET = new Set(IMAGEGEN_INVOCATION_EXCEPTION_STATES);
const LANE_SET = new Set(['generation', 'gallery-revision', 'gallery-derivation']);
const SHA256 = /^[a-f0-9]{64}$/u;
const RUNTIME_GENERATION = /^[a-f0-9]{32}$/u;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_RECEIPT_BYTES = 2 * 1024 * 1024;
const MAX_PNG_BYTES = 128 * 1024 * 1024;
const LOCK_RETRY_LIMIT = 80;
const LOCK_RETRY_DELAY_MS = 25;
const LOCK_RELEASE_RETRY_LIMIT = 3;
const LOCK_RELEASE_RETRY_WINDOW_MS = 500;
const LOCK_RELEASE_RETRY_BASE_DELAY_MS = 25;

const RECEIPT_KEYS = Object.freeze([
  'version',
  'projectId',
  'projectRootIdentity',
  'lane',
  'executionId',
  'slot',
  'claimId',
  'nonce',
  'fenceEpoch',
  'runtimeGeneration',
  'threadId',
  'turnId',
  'itemId',
  'promptSha256',
  'sourceImageFingerprint',
  'referenceFingerprints',
  'state',
  'stableState',
  'claimedAt',
  'registeredAt',
  'turnStartedAt',
  'imageStartedAt',
  'imageCompletedAt',
  'savedPath',
  'revisedPrompt',
  'pngSha256',
  'turnDispatchId',
  'turnDispatchRegisteredAt',
  'turnStartProtection',
  'turnInterruptDispatchId',
  'turnInterruptRequestedAt',
  'turnInterruptOutcome',
  'turnInterruptReasonCode',
  'turnInterruptObservedAt',
  'exception',
  'retirement',
  'retiredAt',
  'updatedAt'
]);
const CLAIM_IDENTITY_KEYS = Object.freeze([
  'projectId',
  'projectRootIdentity',
  'lane',
  'executionId',
  'slot',
  'claimId',
  'nonce',
  'fenceEpoch',
  'runtimeGeneration'
]);
const INITIALIZE_KEYS = Object.freeze([
  'identity',
  'promptSha256',
  'sourceImageFingerprint',
  'referenceFingerprints'
]);
const RECORD_IMAGE_COMPLETED_KEYS = Object.freeze(['evidence', 'identity']);
const AUTHORIZE_TURN_INTERRUPT_KEYS = Object.freeze([
  'dispatchId',
  'identity',
  'threadId',
  'turnId'
]);
const RECORD_TURN_INTERRUPT_OUTCOME_KEYS = Object.freeze([
  'dispatchId',
  'identity',
  'outcome',
  'threadId',
  'turnId'
]);
const RECORD_TURN_INTERRUPT_OUTCOME_WITH_REASON_KEYS = Object.freeze([
  ...RECORD_TURN_INTERRUPT_OUTCOME_KEYS,
  'reasonCode'
]);
const TURN_START_PROTECTION_KEYS = Object.freeze([
  'connectionEpoch',
  'dispatchId',
  'failureCode',
  'lifecycleState',
  'observedAt',
  'requestId',
  'runtimeGeneration'
]);
const EXCEPTION_KEYS = Object.freeze(['message', 'observedAt', 'reasonCode']);
const RETIREMENT_KEYS = Object.freeze(['message', 'observedAt', 'reasonCode']);
const TURN_START_PROTECTION_STATES = new Set([
  'turn_start_uncertain',
  'turn_id_persist_failed'
]);
const TURN_INTERRUPT_OUTCOMES = new Set(['acknowledged', 'uncertain']);

const targetOperations = new Map();

export class ImagegenInvocationReceiptError extends Error {
  constructor(code, message, { details = null, cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ImagegenInvocationReceiptError';
    this.code = code;
    this.details = details;
  }
}

const fail = (code, message, options = undefined) => {
  throw new ImagegenInvocationReceiptError(code, message, options);
};

const isRecord = (value) => value !== null && typeof value === 'object'
  && !Array.isArray(value);

const hasExactKeys = (value, keys) => isRecord(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');

const assertExactRecord = (value, keys, label) => {
  if (!hasExactKeys(value, keys)) {
    throw new TypeError(`${label} must contain exactly: ${keys.join(', ')}`);
  }
};

const clone = (value) => structuredClone(value);

const deepFreeze = (value) => {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const entry of Object.values(value)) deepFreeze(entry);
  return Object.freeze(value);
};

const cloneFrozen = (value) => deepFreeze(clone(value));

const safeText = (value, label, maximumLength = 512) => {
  if (typeof value !== 'string' || value.length < 1 || value.length > maximumLength
    || value.trim() !== value || CONTROL_CHARACTER.test(value)) {
    throw new TypeError(`${label} must be non-empty, trimmed, control-safe text`);
  }
  return value;
};

const nullableSafeText = (value, label, maximumLength = 512) => value === null
  ? null
  : safeText(value, label, maximumLength);

const nullableBoundedString = (value, label, maximumLength) => {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length > maximumLength || value.includes('\0')) {
    throw new TypeError(`${label} must be a bounded NUL-free string`);
  }
  return value;
};

const normalizeRequestId = (value) => {
  if (value === null) return null;
  if (Number.isSafeInteger(value) && value >= 0) return value;
  return safeText(value, 'requestId', 512);
};

const normalizeConnectionEpoch = (value) => {
  if (value === null) return null;
  if (Number.isSafeInteger(value) && value >= 0) return value;
  return safeText(value, 'connectionEpoch', 512);
};

const canonicalJsonValue = (value, seen = new Set()) => {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'object') {
    throw new TypeError('fingerprint evidence must contain only JSON values');
  }
  if (seen.has(value)) throw new TypeError('fingerprint evidence cannot contain cycles');
  seen.add(value);
  if (Array.isArray(value)) {
    const result = value.map((entry) => canonicalJsonValue(entry, seen));
    seen.delete(value);
    return result;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError('fingerprint evidence must contain only plain JSON objects');
  }
  const result = {};
  for (const key of Object.keys(value).sort()) {
    result[key] = canonicalJsonValue(value[key], seen);
  }
  seen.delete(value);
  return result;
};

const hashJson = (value) => createHash('sha256')
  .update(JSON.stringify(canonicalJsonValue(value)), 'utf8')
  .digest('hex');

const normalizeFingerprint = (value, label, { nullable = false } = {}) => {
  if (nullable && value === null) return null;
  try {
    return canonicalJsonValue(value);
  } catch (cause) {
    throw new TypeError(`${label} is not canonical JSON fingerprint evidence`, { cause });
  }
};

const normalizeReferenceFingerprints = (value) => {
  if (!Array.isArray(value) || value.length > 16) {
    throw new TypeError('referenceFingerprints must be an array of at most 16 entries');
  }
  return value.map((entry, index) => normalizeFingerprint(
    entry,
    `referenceFingerprints[${index}]`
  ));
};

const normalizeClaimIdentity = (value) => {
  assertExactRecord(value, CLAIM_IDENTITY_KEYS, 'ImageGen claim identity');
  const lane = safeText(value.lane, 'lane');
  if (!LANE_SET.has(lane)) throw new TypeError(`unsupported ImageGen lane: ${lane}`);
  if (!Number.isSafeInteger(value.slot) || value.slot < 1 || value.slot > 4) {
    throw new TypeError('slot must be an integer from 1 through 4');
  }
  if (!Number.isSafeInteger(value.fenceEpoch) || value.fenceEpoch < 0) {
    throw new TypeError('fenceEpoch must be a non-negative safe integer');
  }
  if (typeof value.runtimeGeneration !== 'string'
    || !RUNTIME_GENERATION.test(value.runtimeGeneration)) {
    throw new TypeError('runtimeGeneration must be a lowercase 128-bit hex token');
  }
  return Object.freeze({
    projectId: safeText(value.projectId, 'projectId'),
    projectRootIdentity: safeText(value.projectRootIdentity, 'projectRootIdentity', 1024),
    lane,
    executionId: safeText(value.executionId, 'executionId'),
    slot: value.slot,
    claimId: safeText(value.claimId, 'claimId'),
    nonce: safeText(value.nonce, 'nonce'),
    fenceEpoch: value.fenceEpoch,
    runtimeGeneration: value.runtimeGeneration
  });
};

const identityOf = (receipt) => Object.fromEntries(
  CLAIM_IDENTITY_KEYS.map((key) => [key, receipt[key]])
);

const sameClaimIdentity = (left, right) => hashJson(normalizeClaimIdentity(left))
  === hashJson(normalizeClaimIdentity(right));

const assertSha256 = (value, label) => {
  if (typeof value !== 'string' || !SHA256.test(value)) {
    throw new TypeError(`${label} must be a lowercase SHA-256 hex digest`);
  }
  return value;
};

const timestampMilliseconds = (value) => {
  if (typeof value !== 'string') return null;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value
    ? milliseconds
    : null;
};

const normalizeTimestamp = (value, label, { nullable = false } = {}) => {
  if (nullable && value === null) return null;
  if (timestampMilliseconds(value) === null) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', `${label} is not an exact ISO timestamp`);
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
    fail('IMAGEGEN_INVOCATION_CLOCK_ROLLBACK', 'system time moved behind the receipt update time');
  }
  return result;
};

const normalizeTurnStartProtection = (value, identity) => {
  if (value === null) return null;
  if (!hasExactKeys(value, TURN_START_PROTECTION_KEYS)) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', 'turn/start protection evidence is invalid');
  }
  const lifecycleState = safeText(value.lifecycleState, 'lifecycleState', 256);
  if (!TURN_START_PROTECTION_STATES.has(lifecycleState)) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', 'turn/start protection state is unsupported');
  }
  const runtimeGeneration = value.runtimeGeneration === null
    ? null
    : assertRuntimeGeneration(value.runtimeGeneration);
  if (runtimeGeneration !== null && runtimeGeneration !== identity.runtimeGeneration) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', 'turn/start protection runtime changed');
  }
  return {
    dispatchId: safeText(value.dispatchId, 'dispatchId', 512),
    lifecycleState,
    failureCode: nullableSafeText(value.failureCode, 'failureCode', 256),
    requestId: normalizeRequestId(value.requestId),
    runtimeGeneration,
    connectionEpoch: normalizeConnectionEpoch(value.connectionEpoch),
    observedAt: normalizeTimestamp(value.observedAt, 'turnStartProtection.observedAt')
  };
};

const assertRuntimeGeneration = (value) => {
  if (typeof value !== 'string' || !RUNTIME_GENERATION.test(value)) {
    throw new TypeError('runtimeGeneration must be a lowercase 128-bit hex token');
  }
  return value;
};

const normalizeException = (value) => {
  if (value === null) return null;
  if (!hasExactKeys(value, EXCEPTION_KEYS)) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', 'exception evidence is invalid');
  }
  return {
    reasonCode: safeText(value.reasonCode, 'reasonCode', 256),
    message: safeText(value.message, 'message', 4096),
    observedAt: normalizeTimestamp(value.observedAt, 'exception.observedAt')
  };
};

const normalizeRetirement = (value) => {
  if (value === null) return null;
  if (!hasExactKeys(value, RETIREMENT_KEYS)) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', 'retirement evidence is invalid');
  }
  return {
    reasonCode: safeText(value.reasonCode, 'retirement.reasonCode', 256),
    message: safeText(value.message, 'retirement.message', 4096),
    observedAt: normalizeTimestamp(value.observedAt, 'retirement.observedAt')
  };
};

const stableStateIndex = (value) => IMAGEGEN_INVOCATION_STABLE_STATES.indexOf(value);

const validateStoredReceipt = (value) => {
  if (!hasExactKeys(value, RECEIPT_KEYS) || value.version !== 1) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', 'invocation receipt fields or version are invalid');
  }
  const identity = normalizeClaimIdentity(identityOf(value));
  const state = safeText(value.state, 'state');
  const stableState = safeText(value.stableState, 'stableState');
  if (!STABLE_STATE_SET.has(stableState)
    || (!STABLE_STATE_SET.has(state) && !EXCEPTION_STATE_SET.has(state))
    || (STABLE_STATE_SET.has(state) && state !== stableState)) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', 'invocation receipt state is inconsistent');
  }
  const threadId = nullableSafeText(value.threadId, 'threadId');
  const turnId = nullableSafeText(value.turnId, 'turnId');
  const itemId = nullableSafeText(value.itemId, 'itemId');
  if ((turnId !== null && threadId === null) || (itemId !== null && turnId === null)) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', 'thread/turn/item identity is not monotonic');
  }
  const claimedAt = normalizeTimestamp(value.claimedAt, 'claimedAt');
  const updatedAt = normalizeTimestamp(value.updatedAt, 'updatedAt');
  const registeredAt = normalizeTimestamp(value.registeredAt, 'registeredAt', { nullable: true });
  const turnStartedAt = normalizeTimestamp(value.turnStartedAt, 'turnStartedAt', { nullable: true });
  const imageStartedAt = normalizeTimestamp(value.imageStartedAt, 'imageStartedAt', { nullable: true });
  const imageCompletedAt = normalizeTimestamp(
    value.imageCompletedAt,
    'imageCompletedAt',
    { nullable: true }
  );
  const turnDispatchId = nullableSafeText(value.turnDispatchId, 'turnDispatchId');
  const turnDispatchRegisteredAt = normalizeTimestamp(
    value.turnDispatchRegisteredAt,
    'turnDispatchRegisteredAt',
    { nullable: true }
  );
  const turnInterruptDispatchId = nullableSafeText(
    value.turnInterruptDispatchId,
    'turnInterruptDispatchId'
  );
  const turnInterruptRequestedAt = normalizeTimestamp(
    value.turnInterruptRequestedAt,
    'turnInterruptRequestedAt',
    { nullable: true }
  );
  const turnInterruptOutcome = value.turnInterruptOutcome === null
    ? null
    : safeText(value.turnInterruptOutcome, 'turnInterruptOutcome', 64);
  if (turnInterruptOutcome !== null && !TURN_INTERRUPT_OUTCOMES.has(turnInterruptOutcome)) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', 'turn interrupt outcome is unsupported');
  }
  const turnInterruptReasonCode = nullableSafeText(
    value.turnInterruptReasonCode,
    'turnInterruptReasonCode',
    256
  );
  const turnInterruptObservedAt = normalizeTimestamp(
    value.turnInterruptObservedAt,
    'turnInterruptObservedAt',
    { nullable: true }
  );
  const retiredAt = normalizeTimestamp(value.retiredAt, 'retiredAt', { nullable: true });
  const chronology = [
    registeredAt,
    turnDispatchRegisteredAt,
    turnStartedAt,
    imageStartedAt,
    imageCompletedAt,
    retiredAt
  ]
    .filter((entry) => entry !== null)
    .map(Date.parse);
  if (Date.parse(updatedAt) < Date.parse(claimedAt)
    || chronology.some((entry) => entry < Date.parse(claimedAt)
      || entry > Date.parse(updatedAt))
    || chronology.some((entry, index) => index > 0 && entry < chronology[index - 1])) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', 'invocation receipt timestamps are not monotonic');
  }
  const phase = stableStateIndex(stableState);
  if ((turnDispatchId === null) !== (turnDispatchRegisteredAt === null)) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', 'turn dispatch identity is incomplete');
  }
  if (turnDispatchRegisteredAt !== null && phase < 1) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', 'turn dispatch predates invocation registration');
  }
  if ((turnInterruptDispatchId === null) !== (turnInterruptRequestedAt === null)) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', 'turn interrupt dispatch identity is incomplete');
  }
  if ((turnInterruptOutcome === null) !== (turnInterruptObservedAt === null)
    || (turnInterruptOutcome === null && turnInterruptReasonCode !== null)) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', 'turn interrupt outcome evidence is incomplete');
  }
  if (turnInterruptOutcome !== null && turnInterruptDispatchId === null) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', 'turn interrupt outcome lacks its dispatch gate');
  }
  if (turnInterruptRequestedAt !== null
    && (phase < 2 || threadId === null || turnId === null)) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', 'turn interrupt predates an exact started turn');
  }
  if (turnInterruptRequestedAt !== null
    && (Date.parse(turnInterruptRequestedAt) < Date.parse(turnStartedAt)
      || Date.parse(turnInterruptRequestedAt) > Date.parse(updatedAt)
      || (retiredAt !== null
        && Date.parse(turnInterruptRequestedAt) > Date.parse(retiredAt)))) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', 'turn interrupt request timestamp is out of order');
  }
  if (turnInterruptObservedAt !== null
    && (Date.parse(turnInterruptObservedAt) < Date.parse(turnInterruptRequestedAt)
      || Date.parse(turnInterruptObservedAt) > Date.parse(updatedAt)
      || (retiredAt !== null
        && Date.parse(turnInterruptObservedAt) > Date.parse(retiredAt)))) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', 'turn interrupt outcome timestamp is out of order');
  }
  const requirements = [
    [1, threadId !== null && registeredAt !== null],
    [2, turnDispatchId !== null && turnId !== null && turnStartedAt !== null],
    [3, itemId !== null && imageStartedAt !== null],
    [4, value.savedPath !== null && value.pngSha256 !== null && imageCompletedAt !== null]
  ];
  if (requirements.some(([minimum, satisfied]) => phase >= minimum && !satisfied)) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', 'invocation receipt phase evidence is incomplete');
  }
  if (phase < 1 && (threadId !== null || registeredAt !== null)
    || phase < 2 && (turnId !== null || turnStartedAt !== null)
    || phase < 3 && (itemId !== null || imageStartedAt !== null)
    || phase < 4 && (value.savedPath !== null || value.pngSha256 !== null
      || imageCompletedAt !== null || value.revisedPrompt !== null)) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', 'invocation receipt contains evidence ahead of its phase');
  }
  const turnStartProtection = normalizeTurnStartProtection(value.turnStartProtection, identity);
  if (turnStartProtection !== null && phase < 1) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', 'turn/start protection predates invocation registration');
  }
  if (turnStartProtection !== null
    && (Date.parse(turnStartProtection.observedAt) < Date.parse(registeredAt)
      || Date.parse(turnStartProtection.observedAt) > Date.parse(updatedAt))) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', 'turn/start protection timestamp is out of order');
  }
  if (turnStartProtection !== null
    && Date.parse(turnStartProtection.observedAt) < Date.parse(turnDispatchRegisteredAt)) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', 'turn/start protection predates its dispatch gate');
  }
  if (turnStartProtection !== null && turnStartProtection.dispatchId !== turnDispatchId) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', 'turn/start protection dispatch identity conflicts');
  }
  const exception = normalizeException(value.exception);
  if ((STABLE_STATE_SET.has(state) && exception !== null)
    || (EXCEPTION_STATE_SET.has(state) && state !== 'retired' && exception === null)) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', 'exception state and evidence do not agree');
  }
  if (exception !== null
    && (Date.parse(exception.observedAt) < Date.parse(claimedAt)
      || Date.parse(exception.observedAt) > Date.parse(updatedAt))) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', 'exception timestamp is out of order');
  }
  const retirement = normalizeRetirement(value.retirement);
  if ((state === 'retired') !== (retiredAt !== null && retirement !== null)) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', 'retired state and timestamp do not agree');
  }
  if (state !== 'retired' && retirement !== null) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', 'non-retired receipt contains retirement evidence');
  }
  if (state === 'retired' && retiredAt !== retirement.observedAt) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', 'retirement evidence and timestamp conflict');
  }
  return Object.freeze({
    version: 1,
    ...identity,
    threadId,
    turnId,
    itemId,
    promptSha256: assertSha256(value.promptSha256, 'promptSha256'),
    sourceImageFingerprint: normalizeFingerprint(
      value.sourceImageFingerprint,
      'sourceImageFingerprint',
      { nullable: true }
    ),
    referenceFingerprints: normalizeReferenceFingerprints(value.referenceFingerprints),
    state,
    stableState,
    claimedAt,
    registeredAt,
    turnStartedAt,
    imageStartedAt,
    imageCompletedAt,
    savedPath: nullableSafeText(value.savedPath, 'savedPath', 32_768),
    revisedPrompt: nullableBoundedString(value.revisedPrompt, 'revisedPrompt', 1_000_000),
    pngSha256: value.pngSha256 === null ? null : assertSha256(value.pngSha256, 'pngSha256'),
    turnDispatchId,
    turnDispatchRegisteredAt,
    turnStartProtection,
    turnInterruptDispatchId,
    turnInterruptRequestedAt,
    turnInterruptOutcome,
    turnInterruptReasonCode,
    turnInterruptObservedAt,
    exception,
    retirement,
    retiredAt,
    updatedAt
  });
};

const comparablePath = (value) => {
  const normalized = resolve(value).replace(/^\\\\\?\\/u, '');
  return process.platform === 'win32' ? normalized.toLocaleLowerCase('en-US') : normalized;
};

const canonicalNonRootPath = (value, label) => {
  if (typeof value !== 'string' || !value || value.includes('\0') || !isAbsolute(value)) {
    throw new TypeError(`${label} must be an absolute canonical path`);
  }
  const normalized = resolve(value);
  if (normalized !== value || normalized === parse(normalized).root) {
    throw new TypeError(`${label} must be canonical and cannot be a filesystem root`);
  }
  return normalized;
};

const isWithin = (root, target) => {
  const child = relative(root, target);
  return child !== '' && child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child);
};

const assertPlainDirectory = async (target, label) => {
  let info;
  let canonical;
  try {
    [info, canonical] = await Promise.all([lstat(target), realpath(target)]);
  } catch (cause) {
    fail('IMAGEGEN_INVOCATION_STORAGE_UNAVAILABLE', `${label} is unavailable`, { cause });
  }
  if (!info.isDirectory() || info.isSymbolicLink()
    || comparablePath(canonical) !== comparablePath(target)) {
    fail('IMAGEGEN_INVOCATION_STORAGE_UNSAFE', `${label} is not a plain canonical directory`);
  }
  return canonical;
};

const assertReceiptParent = async (receiptFile) => {
  await assertPlainDirectory(resolve(receiptFile, '..'), 'invocation receipt directory');
};

const sameFileSnapshot = (left, right) => left.dev === right.dev
  && left.ino === right.ino
  && left.size === right.size
  && left.mtimeMs === right.mtimeMs
  && left.ctimeMs === right.ctimeMs;

export const inspectGeneratedPng = async ({ generatedImagesRoot, savedPath } = {}) => {
  const root = canonicalNonRootPath(generatedImagesRoot, 'generatedImagesRoot');
  const target = canonicalNonRootPath(savedPath, 'savedPath');
  const canonicalRoot = await assertPlainDirectory(root, 'Codex generated_images root');
  if (!isWithin(canonicalRoot, target) || extname(target).toLocaleLowerCase('en-US') !== '.png') {
    fail('IMAGEGEN_SAVED_PATH_UNSAFE', 'savedPath is outside the active Codex generated_images root');
  }
  const segments = relative(canonicalRoot, target).split(sep);
  let cursor = canonicalRoot;
  for (const segment of segments.slice(0, -1)) {
    cursor = resolve(cursor, segment);
    await assertPlainDirectory(cursor, 'savedPath parent');
  }
  let initial;
  let canonicalTarget;
  try {
    [initial, canonicalTarget] = await Promise.all([lstat(target), realpath(target)]);
  } catch (cause) {
    fail('IMAGEGEN_SAVED_PATH_NOT_READY', 'savedPath is not available yet', { cause });
  }
  if (!initial.isFile() || initial.isSymbolicLink()
    || comparablePath(canonicalTarget) !== comparablePath(target)
    || !isWithin(canonicalRoot, canonicalTarget)
    || initial.size < PNG_SIGNATURE.length
    || initial.size > MAX_PNG_BYTES) {
    fail('IMAGEGEN_SAVED_PATH_UNSAFE', 'savedPath is not a safe bounded PNG file');
  }
  let handle = null;
  let bytes;
  try {
    handle = await open(target, 'r');
    const opened = await handle.stat();
    if (!sameFileSnapshot(initial, opened)) {
      fail('IMAGEGEN_SAVED_PATH_NOT_READY', 'savedPath changed before it could be opened');
    }
    bytes = Buffer.alloc(initial.size);
    let offset = 0;
    while (offset < bytes.length) {
      const chunk = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (chunk.bytesRead === 0) break;
      offset += chunk.bytesRead;
    }
    const trailing = await handle.read(Buffer.alloc(1), 0, 1, bytes.length);
    const openedAfterRead = await handle.stat();
    if (offset !== bytes.length || trailing.bytesRead !== 0
      || !sameFileSnapshot(opened, openedAfterRead)) {
      fail('IMAGEGEN_SAVED_PATH_NOT_READY', 'savedPath changed while it was read');
    }
  } catch (cause) {
    if (cause instanceof ImagegenInvocationReceiptError) throw cause;
    fail('IMAGEGEN_SAVED_PATH_NOT_READY', 'savedPath cannot be read yet', { cause });
  } finally {
    await handle?.close().catch(() => {});
  }
  let final;
  let canonicalAfterRead;
  try {
    [final, canonicalAfterRead] = await Promise.all([lstat(target), realpath(target)]);
  } catch (cause) {
    fail('IMAGEGEN_SAVED_PATH_NOT_READY', 'savedPath changed while it was read', { cause });
  }
  if (!sameFileSnapshot(initial, final)
    || comparablePath(canonicalAfterRead) !== comparablePath(target)
    || bytes.byteLength !== final.size
    || !bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    fail('IMAGEGEN_SAVED_PATH_UNSAFE', 'savedPath changed or is not a PNG');
  }
  return Object.freeze({
    savedPath: target,
    pngSha256: createHash('sha256').update(bytes).digest('hex'),
    byteLength: bytes.byteLength
  });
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

const wait = (milliseconds) => new Promise((resolveWait) => {
  setTimeout(resolveWait, milliseconds);
});

const withReceiptFileLock = async (
  receiptFile,
  operation,
  {
    releasePipelineLockImpl = releasePipelineLock,
    lockReleaseNow = Date.now,
    lockReleaseWaitImpl = wait
  } = {}
) => {
  const lockPath = `${receiptFile}.lock`;
  let acquired = null;
  let lastBusy = null;
  for (let attempt = 0; attempt < LOCK_RETRY_LIMIT; attempt += 1) {
    try {
      acquired = await acquirePipelineLock(lockPath, {
        kind: 'imagegen_invocation_receipt',
        key: parse(receiptFile).base,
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
    fail('IMAGEGEN_INVOCATION_RECEIPT_BUSY', 'invocation receipt transaction is busy', {
      cause: lastBusy
    });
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
        'IMAGEGEN_INVOCATION_RECEIPT_RELEASE_UNCERTAIN',
        'invocation receipt 已提交，但 transaction lock release remains busy',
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

const readReceipt = async (receiptFile) => {
  let text;
  try {
    text = await readFile(receiptFile, 'utf8');
  } catch (cause) {
    if (cause?.code === 'ENOENT') return null;
    fail('IMAGEGEN_INVOCATION_RECEIPT_READ_FAILED', 'cannot read invocation receipt', { cause });
  }
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_RECEIPT_BYTES) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', 'invocation receipt is too large');
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch (cause) {
    fail('IMAGEGEN_INVOCATION_RECEIPT_INVALID', 'invocation receipt is not JSON', { cause });
  }
  return validateStoredReceipt(value);
};

const immutableInputMatches = (receipt, input) => receipt.promptSha256 === input.promptSha256
  && hashJson(receipt.sourceImageFingerprint) === hashJson(input.sourceImageFingerprint)
  && hashJson(receipt.referenceFingerprints) === hashJson(input.referenceFingerprints);

/**
 * Durable, cross-process invocation evidence through `image_recorded`.
 *
 * This store intentionally does not implement staged, evidence_verified,
 * publishing, or completed. Those claim phases must be advanced by the
 * project persistence transaction, where the complete business fence and
 * formal output/receipt state can be checked atomically. Treating this file as
 * a completion authority is a contract violation.
 */
export const createImagegenInvocationReceiptStore = ({
  receiptFile,
  generatedImagesRoot,
  now = () => new Date(),
  writeJsonFileAtomicImpl = writeJsonFileAtomic,
  inspectGeneratedPngImpl = inspectGeneratedPng,
  releasePipelineLockImpl = releasePipelineLock,
  lockReleaseNow = Date.now,
  lockReleaseWaitImpl = wait
} = {}) => {
  const target = canonicalNonRootPath(receiptFile, 'receiptFile');
  const generatedRoot = canonicalNonRootPath(generatedImagesRoot, 'generatedImagesRoot');
  if (typeof now !== 'function' || typeof writeJsonFileAtomicImpl !== 'function'
    || typeof inspectGeneratedPngImpl !== 'function'
    || typeof releasePipelineLockImpl !== 'function'
    || typeof lockReleaseNow !== 'function'
    || typeof lockReleaseWaitImpl !== 'function') {
    throw new TypeError('ImageGen invocation receipt store dependencies are invalid');
  }

  const withFileLock = (operation) => withReceiptFileLock(target, operation, {
    releasePipelineLockImpl,
    lockReleaseNow,
    lockReleaseWaitImpl
  });

  const inspect = () => withTargetOperation(target, async () => {
    await assertReceiptParent(target);
    const receipt = await readReceipt(target);
    if (receipt === null) {
      fail('IMAGEGEN_INVOCATION_RECEIPT_NOT_FOUND', 'invocation receipt does not exist');
    }
    return cloneFrozen(receipt);
  });

  const mutate = (operation) => withTargetOperation(target, async () => {
    await assertReceiptParent(target);
    return withFileLock(async () => {
      const previous = await readReceipt(target);
      if (previous === null) {
        fail('IMAGEGEN_INVOCATION_RECEIPT_NOT_FOUND', 'invocation receipt does not exist');
      }
      const draft = clone(previous);
      const result = await operation(draft);
      draft.updatedAt = currentTimestamp(now, previous.updatedAt);
      const normalized = validateStoredReceipt(draft);
      await writeJsonFileAtomicImpl(target, normalized);
      return result === undefined ? cloneFrozen(normalized) : result;
    });
  });

  const assertFence = (receipt, identity) => {
    const normalized = normalizeClaimIdentity(identity);
    if (!sameClaimIdentity(identityOf(receipt), normalized)) {
      fail('CLAIM_RETIRED', 'ImageGen claim fence no longer matches the invocation receipt', {
        details: { claimId: normalized.claimId, executionId: normalized.executionId }
      });
    }
    if (receipt.state === 'retired') {
      fail('CLAIM_RETIRED', 'ImageGen claim was retired');
    }
    if (receipt.stableState === 'completed') {
      fail('CLAIM_RETIRED', 'completed ImageGen claim cannot be mutated');
    }
    return normalized;
  };

  const requireNormalState = (receipt, expected) => {
    if (receipt.state !== expected || receipt.stableState !== expected) {
      fail('IMAGEGEN_INVOCATION_STATE_CONFLICT', `expected ${expected}, found ${receipt.state}`);
    }
  };

  const requireExactStartedTurn = (receipt, { threadId, turnId }) => {
    const fixedThreadId = safeText(threadId, 'threadId');
    const fixedTurnId = safeText(turnId, 'turnId');
    if (stableStateIndex(receipt.stableState) < stableStateIndex('turn_started')
      || receipt.threadId === null || receipt.turnId === null) {
      fail(
        'IMAGEGEN_INVOCATION_TURN_NOT_BOUND',
        'turn/interrupt requires an already persisted exact turn identity'
      );
    }
    if (receipt.threadId !== fixedThreadId || receipt.turnId !== fixedTurnId) {
      fail('IMAGEGEN_INVOCATION_IDENTITY_CONFLICT', 'turn/interrupt belongs to another turn');
    }
    return { threadId: fixedThreadId, turnId: fixedTurnId };
  };

  const initializeClaim = (input) => withTargetOperation(target, async () => {
    assertExactRecord(input, INITIALIZE_KEYS, 'ImageGen invocation initialization');
    await assertReceiptParent(target);
    const identity = normalizeClaimIdentity(input.identity);
    const normalizedInput = {
      identity,
      promptSha256: assertSha256(input.promptSha256, 'promptSha256'),
      sourceImageFingerprint: normalizeFingerprint(
        input.sourceImageFingerprint,
        'sourceImageFingerprint',
        { nullable: true }
      ),
      referenceFingerprints: normalizeReferenceFingerprints(input.referenceFingerprints)
    };
    return withFileLock(async () => {
      const existing = await readReceipt(target);
      if (existing !== null) {
        if (!sameClaimIdentity(identityOf(existing), identity)
          || !immutableInputMatches(existing, normalizedInput)) {
          fail('IMAGEGEN_INVOCATION_RECEIPT_CONFLICT', 'existing invocation receipt is immutable');
        }
        return cloneFrozen(existing);
      }
      const claimedAt = currentTimestamp(now);
      const receipt = validateStoredReceipt({
        version: 1,
        ...identity,
        threadId: null,
        turnId: null,
        itemId: null,
        promptSha256: normalizedInput.promptSha256,
        sourceImageFingerprint: normalizedInput.sourceImageFingerprint,
        referenceFingerprints: normalizedInput.referenceFingerprints,
        state: 'claimed',
        stableState: 'claimed',
        claimedAt,
        registeredAt: null,
        turnStartedAt: null,
        imageStartedAt: null,
        imageCompletedAt: null,
        savedPath: null,
        revisedPrompt: null,
        pngSha256: null,
        turnDispatchId: null,
        turnDispatchRegisteredAt: null,
        turnStartProtection: null,
        turnInterruptDispatchId: null,
        turnInterruptRequestedAt: null,
        turnInterruptOutcome: null,
        turnInterruptReasonCode: null,
        turnInterruptObservedAt: null,
        exception: null,
        retirement: null,
        retiredAt: null,
        updatedAt: claimedAt
      });
      await writeJsonFileAtomicImpl(target, receipt);
      return cloneFrozen(receipt);
    });
  });

  const registerInvocation = ({ identity, threadId } = {}) => mutate((receipt) => {
    assertFence(receipt, identity);
    const fixedThreadId = safeText(threadId, 'threadId');
    if (receipt.state === 'invocation_registered'
      && receipt.threadId === fixedThreadId) return;
    requireNormalState(receipt, 'claimed');
    receipt.threadId = fixedThreadId;
    receipt.registeredAt = currentTimestamp(now, receipt.updatedAt);
    receipt.state = 'invocation_registered';
    receipt.stableState = 'invocation_registered';
  });

  /**
   * Persist the one turn/start dispatch attempt before the RPC is sent. Once
   * this marker exists, restart code must reconcile the exact managed thread;
   * it may never infer that the request was not sent from the receipt phase.
   */
  const authorizeTurnStart = ({ identity, threadId, dispatchId } = {}) => mutate((receipt) => {
    assertFence(receipt, identity);
    requireNormalState(receipt, 'invocation_registered');
    const fixedThreadId = safeText(threadId, 'threadId');
    const fixedDispatchId = safeText(dispatchId, 'dispatchId');
    if (receipt.threadId !== fixedThreadId) {
      fail('IMAGEGEN_INVOCATION_IDENTITY_CONFLICT', 'turn dispatch belongs to another thread');
    }
    if (receipt.turnDispatchId !== null) {
      fail(
        'IMAGEGEN_INVOCATION_TURN_RECONCILIATION_REQUIRED',
        'turn/start may already have been sent; even the same dispatchId must reconcile before retry',
        { details: { dispatchId: receipt.turnDispatchId } }
      );
    }
    receipt.turnDispatchId = fixedDispatchId;
    receipt.turnDispatchRegisteredAt = currentTimestamp(now, receipt.updatedAt);
  });

  const protectUncertainTurnStart = ({
    identity,
    threadId,
    dispatchId,
    lifecycleState,
    failureCode = null,
    requestId = null,
    runtimeGeneration = null,
    connectionEpoch = null
  } = {}) => mutate((receipt) => {
    assertFence(receipt, identity);
    requireNormalState(receipt, 'invocation_registered');
    if (receipt.threadId !== safeText(threadId, 'threadId')) {
      fail('IMAGEGEN_INVOCATION_IDENTITY_CONFLICT', 'turn/start uncertainty belongs to another thread');
    }
    const fixedDispatchId = safeText(dispatchId, 'dispatchId');
    if (receipt.turnDispatchId === null || receipt.turnDispatchId !== fixedDispatchId) {
      fail('IMAGEGEN_INVOCATION_TURN_UNCERTAIN', 'turn/start uncertainty lacks the persisted dispatch gate');
    }
    const proof = {
      dispatchId: fixedDispatchId,
      lifecycleState: safeText(lifecycleState, 'lifecycleState', 256),
      failureCode: nullableSafeText(failureCode, 'failureCode', 256),
      requestId: normalizeRequestId(requestId),
      runtimeGeneration: runtimeGeneration === null
        ? null
        : assertRuntimeGeneration(runtimeGeneration),
      connectionEpoch: normalizeConnectionEpoch(connectionEpoch),
      observedAt: currentTimestamp(now, receipt.updatedAt)
    };
    if (proof.runtimeGeneration !== null
      && proof.runtimeGeneration !== receipt.runtimeGeneration) {
      fail('IMAGEGEN_INVOCATION_IDENTITY_CONFLICT', 'turn/start uncertainty runtime changed');
    }
    if (receipt.turnStartProtection !== null) {
      const withoutTime = (value) => ({ ...value, observedAt: null });
      if (hashJson(withoutTime(receipt.turnStartProtection)) !== hashJson(withoutTime(proof))) {
        fail('IMAGEGEN_INVOCATION_TURN_UNCERTAIN', 'turn/start is already protected by different evidence');
      }
      return;
    }
    receipt.turnStartProtection = proof;
  });

  const bindTurn = ({ identity, threadId, turnId, dispatchId } = {}) => mutate((receipt) => {
    assertFence(receipt, identity);
    const fixedThreadId = safeText(threadId, 'threadId');
    const fixedTurnId = safeText(turnId, 'turnId');
    const fixedDispatchId = safeText(dispatchId, 'dispatchId');
    if (receipt.state === 'turn_started' && receipt.threadId === fixedThreadId
      && receipt.turnId === fixedTurnId && receipt.turnDispatchId === fixedDispatchId) return;
    requireNormalState(receipt, 'invocation_registered');
    if (receipt.threadId !== fixedThreadId) {
      fail('IMAGEGEN_INVOCATION_IDENTITY_CONFLICT', 'turn belongs to another thread');
    }
    if (receipt.turnDispatchId === null || receipt.turnDispatchId !== fixedDispatchId) {
      fail('IMAGEGEN_INVOCATION_TURN_UNCERTAIN', 'turn cannot bind without its persisted dispatch gate');
    }
    receipt.turnId = fixedTurnId;
    receipt.turnStartedAt = currentTimestamp(now, receipt.updatedAt);
    receipt.state = 'turn_started';
    receipt.stableState = 'turn_started';
  });

  /**
   * Persist the one turn/interrupt dispatch attempt before the RPC is sent.
   * This gate is intentionally independent from the turn/start gate. A marker
   * proves only that interrupt may already have been sent; it never retires a
   * claim, closes a no-image turn, releases capacity, or completes business
   * persistence.
   */
  const authorizeTurnInterrupt = async (input = {}) => {
    assertExactRecord(input, AUTHORIZE_TURN_INTERRUPT_KEYS, 'turn/interrupt authorization');
    const fixedDispatchId = safeText(input.dispatchId, 'dispatchId');
    return mutate((receipt) => {
      assertFence(receipt, input.identity);
      requireExactStartedTurn(receipt, input);
      if (receipt.turnInterruptDispatchId !== null) {
        fail(
          'IMAGEGEN_INVOCATION_INTERRUPT_RECONCILIATION_REQUIRED',
          'turn/interrupt may already have been sent; even the same dispatchId must reconcile',
          { details: { dispatchId: receipt.turnInterruptDispatchId } }
        );
      }
      receipt.turnInterruptDispatchId = fixedDispatchId;
      receipt.turnInterruptRequestedAt = currentTimestamp(now, receipt.updatedAt);
    });
  };

  const recordTurnInterruptOutcome = async (input = {}) => {
    if (!hasExactKeys(input, RECORD_TURN_INTERRUPT_OUTCOME_KEYS)
      && !hasExactKeys(input, RECORD_TURN_INTERRUPT_OUTCOME_WITH_REASON_KEYS)) {
      throw new TypeError(
        'turn/interrupt outcome must contain exact identity, threadId, turnId, dispatchId, '
          + 'outcome and optional reasonCode fields'
      );
    }
    const fixedDispatchId = safeText(input.dispatchId, 'dispatchId');
    const outcome = safeText(input.outcome, 'outcome', 64);
    if (!TURN_INTERRUPT_OUTCOMES.has(outcome)) {
      throw new TypeError('turn/interrupt outcome must be acknowledged or uncertain');
    }
    const reasonCode = Object.hasOwn(input, 'reasonCode')
      ? nullableSafeText(input.reasonCode, 'reasonCode', 256)
      : null;
    return mutate((receipt) => {
      assertFence(receipt, input.identity);
      requireExactStartedTurn(receipt, input);
      if (receipt.turnInterruptDispatchId === null) {
        fail(
          'IMAGEGEN_INVOCATION_INTERRUPT_NOT_AUTHORIZED',
          'turn/interrupt outcome lacks a persisted one-shot dispatch gate'
        );
      }
      if (receipt.turnInterruptDispatchId !== fixedDispatchId) {
        fail(
          'IMAGEGEN_INVOCATION_INTERRUPT_DISPATCH_MISMATCH',
          'turn/interrupt outcome belongs to another dispatch attempt'
        );
      }
      if (receipt.turnInterruptOutcome !== null) {
        if (receipt.turnInterruptOutcome === outcome) return;
        fail(
          'IMAGEGEN_INVOCATION_INTERRUPT_OUTCOME_CONFLICT',
          'turn/interrupt outcome is immutable once observed',
          {
            details: {
              observed: receipt.turnInterruptOutcome,
              requested: outcome
            }
          }
        );
      }
      receipt.turnInterruptOutcome = outcome;
      receipt.turnInterruptReasonCode = reasonCode;
      receipt.turnInterruptObservedAt = currentTimestamp(now, receipt.updatedAt);
    });
  };

  const bindImageStarted = ({ identity, threadId, turnId, itemId } = {}) => mutate((receipt) => {
    assertFence(receipt, identity);
    const fixedThreadId = safeText(threadId, 'threadId');
    const fixedTurnId = safeText(turnId, 'turnId');
    const fixedItemId = safeText(itemId, 'itemId');
    if (receipt.state === 'image_started' && receipt.threadId === fixedThreadId
      && receipt.turnId === fixedTurnId && receipt.itemId === fixedItemId) return;
    requireNormalState(receipt, 'turn_started');
    if (receipt.threadId !== fixedThreadId || receipt.turnId !== fixedTurnId) {
      fail('IMAGEGEN_INVOCATION_IDENTITY_CONFLICT', 'ImageGen item belongs to another turn');
    }
    receipt.itemId = fixedItemId;
    receipt.imageStartedAt = currentTimestamp(now, receipt.updatedAt);
    receipt.state = 'image_started';
    receipt.stableState = 'image_started';
  });

  /**
   * Records only evidence that has passed the audited Codex App Server 0.150
   * collector contract. Independent caller strings are deliberately rejected:
   * they cannot prove that a savedPath belongs to this exact item lifecycle.
   * This still stops at image_recorded; actual Prompt and project publication
   * remain incomplete and must be resolved by the persistence kernel.
   */
  const recordImageCompleted = async (input = {}) => {
    assertExactRecord(
      input,
      RECORD_IMAGE_COMPLETED_KEYS,
      'ImageGen completed evidence recording'
    );
    const { identity, evidence } = input;
    return mutate(async (receipt) => {
      assertFence(receipt, identity);
      const replay = receipt.state === 'image_recorded';
      if (!replay) requireNormalState(receipt, 'image_started');
      const normalizedEvidence = normalizeCodexAppServerV0150CollectorProducedImageGenerationEvidence(
        evidence,
        {
          expectedIdentity: {
            threadId: receipt.threadId,
            turnId: receipt.turnId,
            itemId: receipt.itemId
          },
          protocolToken: VERIFIED_CODEX_APP_SERVER_V0150_IMAGE_GENERATION_PROTOCOL
        }
      );
      if (normalizedEvidence.status !== 'completed'
        || normalizedEvidence.failure !== null
        || normalizedEvidence.savedPath === null
        || normalizedEvidence.snapshots === null) {
        fail(
          'IMAGEGEN_INVOCATION_COMPLETION_UNUSABLE',
          'official ImageGen evidence does not prove a completed item with an exact terminal snapshot and savedPath'
        );
      }
      const inspected = await inspectGeneratedPngImpl({
        generatedImagesRoot: generatedRoot,
        savedPath: normalizedEvidence.savedPath
      });
      const verified = {
        savedPath: canonicalNonRootPath(inspected?.savedPath, 'inspected.savedPath'),
        pngSha256: assertSha256(inspected?.pngSha256, 'inspected.pngSha256')
      };
      if (verified.savedPath !== normalizedEvidence.savedPath) {
        fail(
          'IMAGEGEN_SAVED_PATH_EVIDENCE_CONFLICT',
          'inspected PNG path conflicts with the exact App Server completion evidence'
        );
      }
      const fixedThreadId = normalizedEvidence.threadId;
      const fixedTurnId = normalizedEvidence.turnId;
      const fixedItemId = normalizedEvidence.itemId;
      const fixedRevisedPrompt = normalizedEvidence.revisedPrompt;
      if (receipt.state === 'image_recorded') {
        if (receipt.threadId === fixedThreadId && receipt.turnId === fixedTurnId
          && receipt.itemId === fixedItemId && receipt.savedPath === verified.savedPath
          && receipt.pngSha256 === verified.pngSha256
          && receipt.revisedPrompt === fixedRevisedPrompt) return;
        fail('IMAGEGEN_INVOCATION_IDENTITY_CONFLICT', 'image completion cannot replace recorded evidence');
      }
      if (receipt.threadId !== fixedThreadId || receipt.turnId !== fixedTurnId
        || receipt.itemId !== fixedItemId) {
        fail('IMAGEGEN_INVOCATION_IDENTITY_CONFLICT', 'image completion belongs to another item');
      }
      receipt.savedPath = verified.savedPath;
      receipt.revisedPrompt = fixedRevisedPrompt;
      receipt.pngSha256 = verified.pngSha256;
      receipt.imageCompletedAt = currentTimestamp(now, receipt.updatedAt);
      receipt.state = 'image_recorded';
      receipt.stableState = 'image_recorded';
    });
  };

  const markException = ({ identity, state, reasonCode, message } = {}) => mutate((receipt) => {
    assertFence(receipt, identity);
    if (!EXCEPTION_STATE_SET.has(state) || state === 'retired') {
      throw new TypeError('state must be a non-retirement ImageGen exception state');
    }
    const proof = {
      reasonCode: safeText(reasonCode, 'reasonCode', 256),
      message: safeText(message, 'message', 4096),
      observedAt: currentTimestamp(now, receipt.updatedAt)
    };
    if (receipt.state === state && receipt.exception !== null) {
      const withoutTime = (value) => ({ ...value, observedAt: null });
      if (hashJson(withoutTime(receipt.exception)) === hashJson(withoutTime(proof))) return;
      fail('IMAGEGEN_INVOCATION_STATE_CONFLICT', 'exception evidence is immutable');
    }
    if (EXCEPTION_STATE_SET.has(receipt.state)) {
      fail('IMAGEGEN_INVOCATION_STATE_CONFLICT', 'protected claim cannot change exception state implicitly');
    }
    receipt.state = state;
    receipt.exception = proof;
  });

  const retire = ({ identity, reasonCode, message } = {}) => mutate((receipt) => {
    const normalized = normalizeClaimIdentity(identity);
    if (!sameClaimIdentity(identityOf(receipt), normalized)) {
      fail('CLAIM_RETIRED', 'ImageGen claim fence no longer matches the invocation receipt');
    }
    const proof = {
      reasonCode: safeText(reasonCode, 'reasonCode', 256),
      message: safeText(message, 'message', 4096),
      observedAt: currentTimestamp(now, receipt.updatedAt)
    };
    if (receipt.state === 'retired') {
      const withoutTime = (value) => ({ ...value, observedAt: null });
      if (hashJson(withoutTime(receipt.retirement)) === hashJson(withoutTime(proof))) return;
      fail('CLAIM_RETIRED', 'retired claim evidence is immutable');
    }
    if (receipt.stableState === 'completed') {
      fail('CLAIM_RETIRED', 'completed claim cannot be retired');
    }
    receipt.state = 'retired';
    receipt.retirement = proof;
    receipt.retiredAt = proof.observedAt;
  });

  return Object.freeze({
    initializeClaim,
    registerInvocation,
    authorizeTurnStart,
    protectUncertainTurnStart,
    bindTurn,
    authorizeTurnInterrupt,
    recordTurnInterruptOutcome,
    bindImageStarted,
    recordImageCompleted,
    markException,
    retire,
    readSnapshot: inspect,
    receiptFile: target,
    generatedImagesRoot: generatedRoot
  });
};
