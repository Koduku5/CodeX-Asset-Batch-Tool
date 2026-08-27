import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import {
  basename,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
  sep
} from 'node:path';

import { normalizeClaimFenceV1 } from '../../engine/scripts/lib/imagegen-claim-contract.mjs';
import { writeJsonFileAtomic } from './storage/atomic-json-file.mjs';

const STATE_VERSION = 1;
const MAX_STATE_BYTES = 8 * 1024 * 1024;
const CLOSE_HEADROOM_BYTES = 512 * 1024;
const ACCOUNT_IDENTITY_HASH = /^[0-9a-f]{64}$/u;
const RUNTIME_GENERATION = /^[0-9a-f]{32}$/u;
const RESERVATION_TOKEN = /^[A-Za-z0-9._:-]{8,160}$/u;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u;

export const IMAGEGEN_GLOBAL_LANES = Object.freeze([
  'generation',
  'gallery-revision',
  'gallery-derivation'
]);

export const IMAGEGEN_LANE_CAPACITY = 4;
export const IMAGEGEN_MIN_TOTAL_CAPACITY = 4;
export const IMAGEGEN_MAX_TOTAL_CAPACITY = 12;

export const IMAGEGEN_PROJECT_ADMISSION_STATES = Object.freeze([
  'open',
  'paused',
  'cancelling',
  'cancelled',
  'project_integrity_blocked'
]);

const LANE_SET = new Set(IMAGEGEN_GLOBAL_LANES);
const PROJECT_ADMISSION_SET = new Set(IMAGEGEN_PROJECT_ADMISSION_STATES);
const STATE_KEYS = Object.freeze([
  'abortedReservations',
  'accountIdentityHash',
  'effectiveTotalCapacity',
  'pendingRuntimeGeneration',
  'projectAdmissions',
  'queues',
  'releasedReservations',
  'reservations',
  'runtimeGeneration',
  'sequence',
  'turnClosedReservations',
  'version',
  'withdrawalJournal'
]);
const LEGACY_STATE_KEYS = Object.freeze(
  STATE_KEYS.filter((key) => key !== 'turnClosedReservations')
);
const IDENTITY_KEYS = Object.freeze([
  'claimId',
  'executionId',
  'fenceEpoch',
  'itemId',
  'lane',
  'nonce',
  'projectId',
  'projectRootIdentity',
  'runtimeGeneration',
  'slot',
  'threadId',
  'turnId'
]);
const INVOCATION_IDENTITY_KEYS = Object.freeze(['threadId', 'turnId', 'itemId']);
const TURN_IDENTITY_KEYS = Object.freeze(['threadId', 'turnId']);
const ITEM_IDENTITY_KEYS = Object.freeze(['itemId']);
const PROJECT_ADMISSION_KEYS = Object.freeze(['projectId', 'state', 'updatedAt']);
const PENDING_KEYS = Object.freeze(['identity', 'requestedAt', 'requestedSequence']);
const QUEUE_KEYS = Object.freeze([
  'lane',
  'lastGrantedSequence',
  'pending',
  'projectId'
]);
const RESERVATION_KEYS = Object.freeze([
  'grantedAt',
  'grantedSequence',
  'identity',
  'reservationToken'
]);
const RELEASED_RESERVATION_KEYS = Object.freeze([
  'identity',
  'releasedAt',
  'reservationToken'
]);
const ABORTED_RESERVATION_KEYS = Object.freeze([
  'abortedAt',
  'identity',
  'reasonCode',
  'reservationToken'
]);
const TURN_CLOSED_RESERVATION_KEYS = Object.freeze([
  'closedAt',
  'closureType',
  'evidence',
  'identity',
  'reservationToken'
]);
const TURN_WITHOUT_IMAGE_EVIDENCE_KEYS = Object.freeze([
  'evidenceFingerprint',
  'evidenceId',
  'imageItemObserved',
  'runtimeGeneration',
  'source',
  'terminalStatus',
  'threadId',
  'turnId',
  'verifiedAt',
  'version'
]);
const TURN_TERMINAL_STATUSES = new Set([
  'completed',
  'failed',
  'cancelled',
  'interrupted'
]);
const TURN_EVIDENCE_SOURCES = new Set([
  'app_server_turn_read',
  'app_server_reconciliation'
]);
const TURN_WITHOUT_IMAGE_EVIDENCE_INPUT_KEYS = Object.freeze([
  'evidenceId',
  'runtimeGeneration',
  'source',
  'terminalStatus',
  'threadId',
  'turnId',
  'verifiedAt'
]);
const TURN_WITHOUT_IMAGE_CLOSURE_TYPE = 'turn_terminated_without_image';
const PENDING_WITHDRAWAL_KEYS = Object.freeze([
  'acknowledgedAt',
  'createdAt',
  'identities',
  'kind',
  'nextState',
  'operationId',
  'previousState',
  'projectId',
  'runtimeGeneration'
]);

const targetOperations = new Map();

export class ImagegenGlobalSchedulerError extends Error {
  constructor(code, message, details = null, cause = null) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ImagegenGlobalSchedulerError';
    this.code = code;
    this.details = details;
  }
}

const fail = (code, message, details = null, cause = null) => {
  throw new ImagegenGlobalSchedulerError(code, message, details, cause);
};

const isRecord = (value) => value !== null
  && typeof value === 'object'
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

const comparablePath = (value) => {
  const normalized = resolve(value).replace(/^\\\\\?\\/u, '').replaceAll('/', sep);
  return process.platform === 'win32' ? normalized.toLocaleLowerCase('en-US') : normalized;
};

const samePath = (left, right) => comparablePath(left) === comparablePath(right);

const validateApplicationStateRoot = (value) => {
  if (typeof value !== 'string' || !value || value.includes('\0') || !isAbsolute(value)) {
    throw new TypeError('applicationStateRoot must be an absolute canonical path');
  }
  const canonical = resolve(value);
  if (!samePath(value, canonical) || samePath(canonical, parse(canonical).root)) {
    throw new TypeError('applicationStateRoot must be canonical and cannot be a filesystem root');
  }
  const rawOffset = value.slice(parse(value).root.length);
  if (!rawOffset || rawOffset.split(/[\\/]+/u).some(
    (segment) => !segment || segment === '.' || segment === '..'
  )) {
    throw new TypeError('applicationStateRoot contains unsafe path segments');
  }
  return canonical;
};

const assertPlainPath = async (target, kind, label) => {
  let info;
  try {
    info = await lstat(target, { bigint: true });
  } catch (error) {
    fail('IMAGEGEN_CAPACITY_PATH_UNAVAILABLE', `${label} is unavailable`, null, error);
  }
  if (info.isSymbolicLink()
    || (kind === 'directory' && !info.isDirectory())
    || (kind === 'file' && !info.isFile())) {
    fail('UNSAFE_IMAGEGEN_CAPACITY_PATH', `${label} must be a plain ${kind}`);
  }
  let canonical;
  try {
    canonical = await realpath(target);
  } catch (error) {
    fail('IMAGEGEN_CAPACITY_PATH_UNAVAILABLE', `${label} cannot be resolved`, null, error);
  }
  if (!samePath(canonical, target)) {
    let canonicalInfo;
    try {
      canonicalInfo = await lstat(canonical, { bigint: true });
    } catch (error) {
      fail('IMAGEGEN_CAPACITY_PATH_UNAVAILABLE', `${label} canonical identity is unavailable`, null, error);
    }
    const sameEntry = String(info.dev) !== '0'
      && String(info.ino) !== '0'
      && String(info.dev) === String(canonicalInfo.dev)
      && String(info.ino) === String(canonicalInfo.ino)
      && info.isDirectory() === canonicalInfo.isDirectory()
      && info.isFile() === canonicalInfo.isFile();
    if (!sameEntry) {
      fail('UNSAFE_IMAGEGEN_CAPACITY_PATH', `${label} resolves through an alias or reparse point`);
    }
  }
};

const ensureChildDirectory = async (parent, name, label) => {
  const target = join(parent, name);
  if (!samePath(resolve(target), target) || relative(resolve(parent), resolve(target)) !== name) {
    fail('UNSAFE_IMAGEGEN_CAPACITY_PATH', `${label} escaped its fixed parent`);
  }
  try {
    await mkdir(target, { recursive: false, mode: 0o700 });
  } catch (error) {
    if (error?.code !== 'EEXIST') {
      fail('IMAGEGEN_CAPACITY_PATH_UNAVAILABLE', `${label} cannot be created`, null, error);
    }
  }
  await assertPlainPath(target, 'directory', label);
  return target;
};

const ensureStateLocation = async ({ applicationStateRoot, target }) => {
  await assertPlainPath(applicationStateRoot, 'directory', 'application state root');
  const stateRoot = await ensureChildDirectory(applicationStateRoot, 'state', 'state directory');
  const capacityRoot = await ensureChildDirectory(
    stateRoot,
    'imagegen-capacity',
    'ImageGen capacity directory'
  );
  if (!samePath(join(capacityRoot, basename(target)), target)
    || !ACCOUNT_IDENTITY_HASH.test(basename(target).replace(/\.v1\.json$/u, ''))) {
    fail('UNSAFE_IMAGEGEN_CAPACITY_PATH', 'ImageGen capacity state target is not exact');
  }
  try {
    await assertPlainPath(target, 'file', 'ImageGen capacity state file');
  } catch (error) {
    if (error instanceof ImagegenGlobalSchedulerError
      && error.cause?.code === 'ENOENT') return capacityRoot;
    throw error;
  }
  return capacityRoot;
};

const withTargetLock = (target, operation) => {
  const previous = targetOperations.get(target) ?? Promise.resolve();
  const result = previous.then(operation, operation);
  const tail = result.then(() => undefined, () => undefined);
  targetOperations.set(target, tail);
  return result.finally(() => {
    if (targetOperations.get(target) === tail) targetOperations.delete(target);
  });
};

const assertIdentifier = (value, label) => {
  if (typeof value !== 'string' || value.length < 1 || value.length > 256
    || value.trim() !== value || CONTROL_CHARACTER.test(value)) {
    throw new TypeError(`${label} must be a trimmed non-control string of at most 256 characters`);
  }
  return value;
};

const assertRuntimeGeneration = (value, label = 'runtimeGeneration') => {
  if (typeof value !== 'string' || !RUNTIME_GENERATION.test(value)) {
    throw new TypeError(`${label} must be a lowercase 128-bit hex token`);
  }
  return value;
};

const assertCapacity = (value) => {
  if (!Number.isSafeInteger(value)
    || value < IMAGEGEN_MIN_TOTAL_CAPACITY
    || value > IMAGEGEN_MAX_TOTAL_CAPACITY) {
    throw new TypeError('effectiveTotalCapacity must be an integer from 4 through 12');
  }
  return value;
};

const normalizeOpaqueIdOrNull = (value, label) => value === null
  ? null
  : assertIdentifier(value, label);

const normalizeIdentity = (value, { invocation = 'either' } = {}) => {
  assertExactRecord(value, IDENTITY_KEYS, 'claim identity');
  let fence;
  try {
    fence = normalizeClaimFenceV1({
      projectId: value.projectId,
      lane: value.lane,
      executionId: value.executionId,
      slot: value.slot,
      claimId: value.claimId,
      nonce: value.nonce,
      fenceEpoch: value.fenceEpoch,
      runtimeGeneration: value.runtimeGeneration
    });
  } catch (error) {
    throw new TypeError('claim identity contains an invalid canonical claim fence', {
      cause: error
    });
  }
  const threadId = normalizeOpaqueIdOrNull(value.threadId, 'threadId');
  const turnId = normalizeOpaqueIdOrNull(value.turnId, 'turnId');
  const itemId = normalizeOpaqueIdOrNull(value.itemId, 'itemId');
  const isUnbound = threadId === null && turnId === null && itemId === null;
  const isTurnBound = threadId !== null && turnId !== null && itemId === null;
  const isBound = threadId !== null && turnId !== null && itemId !== null;
  if (!isUnbound && !isTurnBound && !isBound) {
    throw new TypeError(
      'invocation identity must advance monotonically from all null, to threadId+turnId, to all bound'
    );
  }
  if (invocation === 'unbound' && !isUnbound) {
    throw new TypeError('admission claim identity must have null threadId, turnId and itemId');
  }
  if (invocation === 'turn-bound' && !isTurnBound) {
    throw new TypeError('turn-bound claim identity must bind threadId and turnId with null itemId');
  }
  if (invocation === 'bound' && !isBound) {
    throw new TypeError('release claim identity must bind threadId, turnId and itemId');
  }
  if (!['either', 'unbound', 'turn-bound', 'bound'].includes(invocation)) {
    throw new TypeError('invocation phase constraint is unsupported');
  }
  return Object.freeze({
    projectId: assertIdentifier(fence.projectId, 'projectId'),
    projectRootIdentity: assertIdentifier(value.projectRootIdentity, 'projectRootIdentity'),
    lane: fence.lane,
    executionId: assertIdentifier(fence.executionId, 'executionId'),
    slot: fence.slot,
    claimId: assertIdentifier(fence.claimId, 'claimId'),
    nonce: assertIdentifier(fence.nonce, 'nonce'),
    fenceEpoch: fence.fenceEpoch,
    runtimeGeneration: fence.runtimeGeneration,
    threadId,
    turnId,
    itemId
  });
};

const invocationPhaseOf = (identity) => {
  if (identity.threadId === null) return 'admission';
  return identity.itemId === null ? 'turn-bound' : 'image-bound';
};

const identityKey = (identity) => JSON.stringify(IDENTITY_KEYS.map((key) => identity[key]));

const queueItemKey = (identity) => JSON.stringify([
  identity.projectId,
  identity.projectRootIdentity,
  identity.lane,
  identity.claimId
]);

const admissionIdentityKey = (identity) => identityKey({
  ...identity,
  threadId: null,
  turnId: null,
  itemId: null
});

const claimFenceKey = (identity) => JSON.stringify([
  identity.projectId,
  identity.projectRootIdentity,
  identity.lane,
  identity.executionId,
  identity.slot,
  identity.claimId,
  identity.nonce,
  identity.fenceEpoch
]);

const invocationIdentityKey = (identity) => identity.threadId === null
  ? null
  : JSON.stringify([identity.threadId, identity.turnId, identity.itemId]);

const turnIdentityKey = (identity) => identity.threadId === null
  ? null
  : JSON.stringify(TURN_IDENTITY_KEYS.map((key) => identity[key]));

const queueKey = ({ projectId, lane }) => `${JSON.stringify(projectId)}\0${lane}`;

const isTimestamp = (value) => {
  if (typeof value !== 'string') return false;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) && date.toISOString() === value;
};

const currentTimestamp = (now) => {
  const value = now();
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.valueOf())) throw new TypeError('now returned an invalid time');
  return date.toISOString();
};

const turnWithoutImageEvidenceFingerprint = (evidence) => createHash('sha256')
  .update(JSON.stringify([
    evidence.version,
    evidence.evidenceId,
    evidence.source,
    evidence.runtimeGeneration,
    evidence.threadId,
    evidence.turnId,
    evidence.terminalStatus,
    evidence.imageItemObserved,
    evidence.verifiedAt
  ]), 'utf8')
  .digest('hex');

const normalizeTurnWithoutImageEvidence = (value) => {
  assertExactRecord(value, TURN_WITHOUT_IMAGE_EVIDENCE_KEYS, 'turn-without-image evidence');
  if (value.version !== 1) throw new TypeError('turn-without-image evidence version must be 1');
  const evidence = {
    version: 1,
    evidenceId: assertIdentifier(value.evidenceId, 'evidenceId'),
    source: assertIdentifier(value.source, 'evidence source'),
    runtimeGeneration: assertRuntimeGeneration(value.runtimeGeneration, 'evidence runtimeGeneration'),
    threadId: assertIdentifier(value.threadId, 'evidence threadId'),
    turnId: assertIdentifier(value.turnId, 'evidence turnId'),
    terminalStatus: assertIdentifier(value.terminalStatus, 'evidence terminalStatus'),
    imageItemObserved: value.imageItemObserved,
    verifiedAt: value.verifiedAt,
    evidenceFingerprint: value.evidenceFingerprint
  };
  if (!TURN_EVIDENCE_SOURCES.has(evidence.source)) {
    throw new TypeError('turn-without-image evidence source is unsupported');
  }
  if (!TURN_TERMINAL_STATUSES.has(evidence.terminalStatus)) {
    throw new TypeError('turn-without-image evidence must name a terminal turn status');
  }
  if (evidence.imageItemObserved !== false) {
    throw new TypeError('turn-without-image evidence must state imageItemObserved=false');
  }
  if (!isTimestamp(evidence.verifiedAt)) {
    throw new TypeError('turn-without-image evidence verifiedAt must be an exact ISO timestamp');
  }
  if (typeof evidence.evidenceFingerprint !== 'string'
    || !ACCOUNT_IDENTITY_HASH.test(evidence.evidenceFingerprint)
    || evidence.evidenceFingerprint !== turnWithoutImageEvidenceFingerprint(evidence)) {
    throw new TypeError('turn-without-image evidence fingerprint is invalid');
  }
  return Object.freeze(evidence);
};

export const createTurnWithoutImageEvidence = (input) => {
  assertExactRecord(
    input,
    TURN_WITHOUT_IMAGE_EVIDENCE_INPUT_KEYS,
    'turn-without-image evidence input'
  );
  const evidence = {
    version: 1,
    evidenceId: assertIdentifier(input.evidenceId, 'evidenceId'),
    source: assertIdentifier(input.source, 'evidence source'),
    runtimeGeneration: assertRuntimeGeneration(input.runtimeGeneration, 'evidence runtimeGeneration'),
    threadId: assertIdentifier(input.threadId, 'evidence threadId'),
    turnId: assertIdentifier(input.turnId, 'evidence turnId'),
    terminalStatus: assertIdentifier(input.terminalStatus, 'evidence terminalStatus'),
    imageItemObserved: false,
    verifiedAt: input.verifiedAt,
    evidenceFingerprint: ''
  };
  if (!TURN_EVIDENCE_SOURCES.has(evidence.source)) {
    throw new TypeError('turn-without-image evidence source is unsupported');
  }
  if (!TURN_TERMINAL_STATUSES.has(evidence.terminalStatus)) {
    throw new TypeError('turn-without-image evidence must name a terminal turn status');
  }
  if (!isTimestamp(evidence.verifiedAt)) {
    throw new TypeError('turn-without-image evidence verifiedAt must be an exact ISO timestamp');
  }
  evidence.evidenceFingerprint = turnWithoutImageEvidenceFingerprint(evidence);
  return cloneFrozen(evidence);
};

const assertSequence = (value, label, maximum) => {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    fail('IMAGEGEN_CAPACITY_STATE_INVALID', `${label} is outside the persisted sequence`);
  }
};

const validatePersistedIdentity = (value, options = undefined) => {
  try {
    return normalizeIdentity(value, options);
  } catch (error) {
    fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted claim identity is invalid', null, error);
  }
};

const validateState = (value, expectedAccountIdentityHash) => {
  if (hasExactKeys(value, LEGACY_STATE_KEYS)) {
    value = { ...value, turnClosedReservations: [] };
  }
  if (!hasExactKeys(value, STATE_KEYS)
    || value.version !== STATE_VERSION
    || value.accountIdentityHash !== expectedAccountIdentityHash
    || !ACCOUNT_IDENTITY_HASH.test(value.accountIdentityHash)
    || !RUNTIME_GENERATION.test(value.runtimeGeneration)
    || (value.pendingRuntimeGeneration !== null
      && (!RUNTIME_GENERATION.test(value.pendingRuntimeGeneration)
        || value.pendingRuntimeGeneration === value.runtimeGeneration))
    || !Number.isSafeInteger(value.sequence)
    || value.sequence < 0
    || !Number.isSafeInteger(value.effectiveTotalCapacity)
    || value.effectiveTotalCapacity < IMAGEGEN_MIN_TOTAL_CAPACITY
    || value.effectiveTotalCapacity > IMAGEGEN_MAX_TOTAL_CAPACITY
    || !Array.isArray(value.projectAdmissions)
    || !Array.isArray(value.queues)
    || !Array.isArray(value.reservations)
    || !Array.isArray(value.abortedReservations)
    || !Array.isArray(value.releasedReservations)
    || !Array.isArray(value.turnClosedReservations)
    || !Array.isArray(value.withdrawalJournal)) {
    fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'ImageGen global capacity state has an invalid v1 envelope');
  }

  const projectAdmissions = new Map();
  for (const entry of value.projectAdmissions) {
    if (!hasExactKeys(entry, PROJECT_ADMISSION_KEYS)
      || !PROJECT_ADMISSION_SET.has(entry.state)
      || entry.state === 'open'
      || !isTimestamp(entry.updatedAt)) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted project admission is invalid');
    }
    let projectId;
    try {
      projectId = assertIdentifier(entry.projectId, 'projectId');
    } catch (error) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted project admission identity is invalid', null, error);
    }
    if (projectAdmissions.has(projectId)) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted project admission is duplicated');
    }
    projectAdmissions.set(projectId, entry.state);
  }

  const withdrawalOperationIds = new Set();
  const withdrawnAdmissionIdentities = new Set();
  const normalizedPendingWithdrawals = [];
  for (const entry of value.withdrawalJournal) {
    if (!hasExactKeys(entry, PENDING_WITHDRAWAL_KEYS)
      || !['project_admission', 'runtime_generation_switch'].includes(entry.kind)
      || !Array.isArray(entry.identities)
      || !RUNTIME_GENERATION.test(entry.runtimeGeneration)
      || !isTimestamp(entry.createdAt)
      || !(entry.acknowledgedAt === null || isTimestamp(entry.acknowledgedAt))) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted pending withdrawal is invalid');
    }
    let operationId;
    try {
      operationId = assertIdentifier(entry.operationId, 'withdrawal operationId');
    } catch (error) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'withdrawal operation identity is invalid', null, error);
    }
    if (withdrawalOperationIds.has(operationId)) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'withdrawal operationId is duplicated');
    }
    withdrawalOperationIds.add(operationId);
    const projectWithdrawal = entry.kind === 'project_admission';
    if ((projectWithdrawal
      && (typeof entry.projectId !== 'string'
        || !PROJECT_ADMISSION_SET.has(entry.previousState)
        || !PROJECT_ADMISSION_SET.has(entry.nextState)))
      || (!projectWithdrawal
        && (entry.projectId !== null
          || !RUNTIME_GENERATION.test(entry.previousState)
          || !RUNTIME_GENERATION.test(entry.nextState)
          || entry.runtimeGeneration !== entry.previousState))) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'withdrawal operation states are inconsistent');
    }
    let projectId = null;
    if (projectWithdrawal) {
      try {
        projectId = assertIdentifier(entry.projectId, 'withdrawal projectId');
      } catch (error) {
        fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'withdrawal project identity is invalid', null, error);
      }
    }
    const identities = entry.identities.map((candidate) => {
      const identity = validatePersistedIdentity(candidate, { invocation: 'unbound' });
      const key = claimFenceKey(identity);
      if (withdrawnAdmissionIdentities.has(key)
        || (projectWithdrawal && identity.projectId !== projectId)
        || (!projectWithdrawal && identity.runtimeGeneration !== entry.previousState)) {
        fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'withdrawn claim crossed its operation fence');
      }
      withdrawnAdmissionIdentities.add(key);
      return identity;
    });
    normalizedPendingWithdrawals.push({ ...entry, operationId, projectId, identities });
  }

  const queueKeys = new Set();
  const pendingIdentities = new Set();
  const liveQueueItems = new Set();
  const eventSequences = new Set();
  const normalizedQueues = [];
  for (const entry of value.queues) {
    if (!hasExactKeys(entry, QUEUE_KEYS)
      || !LANE_SET.has(entry.lane)
      || !Array.isArray(entry.pending)
      || (entry.lastGrantedSequence !== null
        && (!Number.isSafeInteger(entry.lastGrantedSequence)
          || entry.lastGrantedSequence < 1
          || entry.lastGrantedSequence > value.sequence))) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted fair queue is invalid');
    }
    let projectId;
    try {
      projectId = assertIdentifier(entry.projectId, 'projectId');
    } catch (error) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted fair queue key is invalid', null, error);
    }
    const key = queueKey({ projectId, lane: entry.lane });
    if (queueKeys.has(key)) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted fair queue key is duplicated');
    }
    queueKeys.add(key);
    const pending = [];
    let previousRequestedSequence = 0;
    for (const request of entry.pending) {
      if (!hasExactKeys(request, PENDING_KEYS) || !isTimestamp(request.requestedAt)) {
        fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted reservation request is invalid');
      }
      assertSequence(request.requestedSequence, 'reservation request sequence', value.sequence);
      if (eventSequences.has(request.requestedSequence)
        || request.requestedSequence <= previousRequestedSequence) {
        fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'reservation request sequence is duplicated or reordered');
      }
      eventSequences.add(request.requestedSequence);
      previousRequestedSequence = request.requestedSequence;
      const identity = validatePersistedIdentity(request.identity, { invocation: 'unbound' });
      if (identity.projectId !== projectId || identity.lane !== entry.lane
        || identity.runtimeGeneration !== value.runtimeGeneration
        || projectAdmissions.has(projectId)) {
        fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted reservation request crossed its queue fence');
      }
      const exactKey = identityKey(identity);
      const itemKey = queueItemKey(identity);
      if (pendingIdentities.has(exactKey)
        || withdrawnAdmissionIdentities.has(claimFenceKey(identity))
        || liveQueueItems.has(itemKey)) {
        fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted reservation request is duplicated');
      }
      pendingIdentities.add(exactKey);
      liveQueueItems.add(itemKey);
      pending.push({ ...request, identity });
    }
    normalizedQueues.push({ ...entry, projectId, pending });
  }

  const reservationTokens = new Set();
  const turnIdentities = new Set();
  const invocationIdentities = new Set();
  const activeByQueue = new Map();
  const activeByLane = new Map(IMAGEGEN_GLOBAL_LANES.map((lane) => [lane, 0]));
  const normalizedReservations = [];
  for (const reservation of value.reservations) {
    if (!hasExactKeys(reservation, RESERVATION_KEYS)
      || typeof reservation.reservationToken !== 'string'
      || !RESERVATION_TOKEN.test(reservation.reservationToken)
      || !isTimestamp(reservation.grantedAt)) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted active reservation is invalid');
    }
    assertSequence(reservation.grantedSequence, 'reservation grant sequence', value.sequence);
    if (eventSequences.has(reservation.grantedSequence)) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'reservation grant sequence is duplicated');
    }
    eventSequences.add(reservation.grantedSequence);
    const identity = validatePersistedIdentity(reservation.identity);
    if (identity.runtimeGeneration !== value.runtimeGeneration) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'active reservation belongs to another runtime generation');
    }
    const exactKey = identityKey(identity);
    const fenceKey = claimFenceKey(identity);
    const itemKey = queueItemKey(identity);
    if (reservationTokens.has(reservation.reservationToken)
      || pendingIdentities.has(exactKey)
      || withdrawnAdmissionIdentities.has(claimFenceKey(identity))
      || liveQueueItems.has(itemKey)) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted active reservation is duplicated');
    }
    reservationTokens.add(reservation.reservationToken);
    const turnKey = turnIdentityKey(identity);
    if (turnKey !== null && turnIdentities.has(turnKey)) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted turn identity is duplicated');
    }
    if (turnKey !== null) turnIdentities.add(turnKey);
    const invocationKey = identity.itemId === null ? null : invocationIdentityKey(identity);
    if (invocationKey !== null && invocationIdentities.has(invocationKey)) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted invocation identity is duplicated');
    }
    if (invocationKey !== null) invocationIdentities.add(invocationKey);
    pendingIdentities.add(exactKey);
    liveQueueItems.add(itemKey);
    const key = queueKey(identity);
    activeByQueue.set(key, (activeByQueue.get(key) ?? 0) + 1);
    activeByLane.set(identity.lane, activeByLane.get(identity.lane) + 1);
    normalizedReservations.push({ ...reservation, identity });
  }
  const abortedAdmissionIdentities = new Set();
  const normalizedAbortedReservations = [];
  for (const aborted of value.abortedReservations) {
    if (!hasExactKeys(aborted, ABORTED_RESERVATION_KEYS)
      || typeof aborted.reservationToken !== 'string'
      || !RESERVATION_TOKEN.test(aborted.reservationToken)
      || !isTimestamp(aborted.abortedAt)) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted aborted reservation is invalid');
    }
    let reasonCode;
    try {
      reasonCode = assertIdentifier(aborted.reasonCode, 'abort reasonCode');
    } catch (error) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'aborted reservation reason is invalid', null, error);
    }
    const identity = validatePersistedIdentity(aborted.identity, { invocation: 'unbound' });
    const exactKey = identityKey(identity);
    const fenceKey = claimFenceKey(identity);
    if (reservationTokens.has(aborted.reservationToken)
      || pendingIdentities.has(exactKey)
      || withdrawnAdmissionIdentities.has(fenceKey)
      || abortedAdmissionIdentities.has(fenceKey)
      || liveQueueItems.has(queueItemKey(identity))) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted aborted reservation is duplicated');
    }
    reservationTokens.add(aborted.reservationToken);
    abortedAdmissionIdentities.add(fenceKey);
    normalizedAbortedReservations.push({ ...aborted, reasonCode, identity });
  }
  if (normalizedReservations.length > IMAGEGEN_MAX_TOTAL_CAPACITY
    || [...activeByLane.values()].some((count) => count > IMAGEGEN_LANE_CAPACITY)) {
    fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted reservations exceed hard capacity');
  }
  if (value.pendingRuntimeGeneration !== null
    && (normalizedReservations.length === 0
      || normalizedQueues.some((entry) => entry.pending.length > 0))) {
    fail(
      'IMAGEGEN_CAPACITY_STATE_INVALID',
      'pending runtime generation must be draining active reservations without queued work'
    );
  }

  for (const entry of normalizedQueues) {
    const key = queueKey(entry);
    if (entry.pending.length === 0 && !activeByQueue.has(key)) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted fair queue has no pending or active work');
    }
    if (activeByQueue.has(key) && entry.lastGrantedSequence === null) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'active fair queue has no grant cursor');
    }
  }
  for (const key of activeByQueue.keys()) {
    if (!queueKeys.has(key)) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'active reservation is missing its fair queue');
    }
  }

  const turnClosedAdmissionIdentities = new Set();
  const turnClosureEvidenceIds = new Set();
  const normalizedTurnClosedReservations = [];
  for (const closed of value.turnClosedReservations) {
    if (!hasExactKeys(closed, TURN_CLOSED_RESERVATION_KEYS)
      || typeof closed.reservationToken !== 'string'
      || !RESERVATION_TOKEN.test(closed.reservationToken)
      || closed.closureType !== TURN_WITHOUT_IMAGE_CLOSURE_TYPE
      || !isTimestamp(closed.closedAt)
      || reservationTokens.has(closed.reservationToken)) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted turn closure is invalid');
    }
    const identity = validatePersistedIdentity(closed.identity, { invocation: 'turn-bound' });
    let evidence;
    try {
      evidence = normalizeTurnWithoutImageEvidence(closed.evidence);
    } catch (error) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted turn closure evidence is invalid', null, error);
    }
    if (evidence.runtimeGeneration !== identity.runtimeGeneration
      || evidence.threadId !== identity.threadId
      || evidence.turnId !== identity.turnId) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted turn closure evidence crossed its identity fence');
    }
    const fenceKey = claimFenceKey(identity);
    const turnKey = turnIdentityKey(identity);
    if (withdrawnAdmissionIdentities.has(fenceKey)
      || abortedAdmissionIdentities.has(fenceKey)
      || turnClosedAdmissionIdentities.has(fenceKey)
      || liveQueueItems.has(queueItemKey(identity))
      || turnIdentities.has(turnKey)
      || turnClosureEvidenceIds.has(evidence.evidenceId)) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted turn closure is duplicated');
    }
    reservationTokens.add(closed.reservationToken);
    turnIdentities.add(turnKey);
    turnClosedAdmissionIdentities.add(fenceKey);
    turnClosureEvidenceIds.add(evidence.evidenceId);
    normalizedTurnClosedReservations.push({ ...closed, identity, evidence });
  }

  const normalizedReleased = [];
  const releasedAdmissionIdentities = new Set();
  for (const released of value.releasedReservations) {
    if (!hasExactKeys(released, RELEASED_RESERVATION_KEYS)
      || typeof released.reservationToken !== 'string'
      || !RESERVATION_TOKEN.test(released.reservationToken)
      || !isTimestamp(released.releasedAt)
      || reservationTokens.has(released.reservationToken)) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted released reservation is invalid');
    }
    const identity = validatePersistedIdentity(released.identity, { invocation: 'bound' });
    if (reservationTokens.has(released.reservationToken)) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'reservation token is both active and released');
    }
    reservationTokens.add(released.reservationToken);
    const turnKey = turnIdentityKey(identity);
    if (turnIdentities.has(turnKey)) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted turn identity is duplicated');
    }
    turnIdentities.add(turnKey);
    const invocationKey = invocationIdentityKey(identity);
    if (invocationIdentities.has(invocationKey)) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted invocation identity is duplicated');
    }
    invocationIdentities.add(invocationKey);
    const releasedAdmissionKey = claimFenceKey(identity);
    if (releasedAdmissionIdentities.has(releasedAdmissionKey)
      || abortedAdmissionIdentities.has(releasedAdmissionKey)
      || turnClosedAdmissionIdentities.has(releasedAdmissionKey)
      || withdrawnAdmissionIdentities.has(releasedAdmissionKey)
      || liveQueueItems.has(queueItemKey(identity))) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'released claim identity is duplicated');
    }
    releasedAdmissionIdentities.add(releasedAdmissionKey);
    normalizedReleased.push({ ...released, identity });
  }

  return {
    ...value,
    projectAdmissions: value.projectAdmissions.map((entry) => ({ ...entry })),
    withdrawalJournal: normalizedPendingWithdrawals,
    queues: normalizedQueues,
    reservations: normalizedReservations,
    abortedReservations: normalizedAbortedReservations,
    turnClosedReservations: normalizedTurnClosedReservations,
    releasedReservations: normalizedReleased
  };
};

const parseState = (text, expectedAccountIdentityHash) => {
  if (Buffer.byteLength(text, 'utf8') > MAX_STATE_BYTES) {
    fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'ImageGen global capacity state is too large');
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'ImageGen global capacity state is not JSON', null, error);
  }
  return validateState(value, expectedAccountIdentityHash);
};

const newState = ({ accountIdentityHash, runtimeGeneration, effectiveTotalCapacity }) => ({
  version: STATE_VERSION,
  accountIdentityHash,
  runtimeGeneration,
  pendingRuntimeGeneration: null,
  effectiveTotalCapacity,
  sequence: 0,
  projectAdmissions: [],
  withdrawalJournal: [],
  queues: [],
  reservations: [],
  abortedReservations: [],
  turnClosedReservations: [],
  releasedReservations: []
});

const nextSequence = (state) => {
  if (!Number.isSafeInteger(state.sequence) || state.sequence >= Number.MAX_SAFE_INTEGER) {
    fail('IMAGEGEN_CAPACITY_SEQUENCE_EXHAUSTED', 'ImageGen capacity sequence is exhausted');
  }
  state.sequence += 1;
  return state.sequence;
};

const assertCloseHeadroom = (state, message) => {
  if (Buffer.byteLength(JSON.stringify(state), 'utf8')
    > MAX_STATE_BYTES - CLOSE_HEADROOM_BYTES) {
    fail('IMAGEGEN_CAPACITY_MAINTENANCE_REQUIRED', message);
  }
};

const projectAdmission = (state, projectId) => state.projectAdmissions
  .find((entry) => entry.projectId === projectId)?.state ?? 'open';

const activeCounts = (state) => {
  const lanes = new Map(IMAGEGEN_GLOBAL_LANES.map((lane) => [lane, 0]));
  for (const reservation of state.reservations) {
    lanes.set(reservation.identity.lane, lanes.get(reservation.identity.lane) + 1);
  }
  return { total: state.reservations.length, lanes };
};

const compareFairQueues = (left, right) => {
  if (left.lastGrantedSequence === null && right.lastGrantedSequence !== null) return -1;
  if (left.lastGrantedSequence !== null && right.lastGrantedSequence === null) return 1;
  if (left.lastGrantedSequence !== right.lastGrantedSequence) {
    return left.lastGrantedSequence - right.lastGrantedSequence;
  }
  const requested = left.pending[0].requestedSequence - right.pending[0].requestedSequence;
  if (requested !== 0) return requested;
  return queueKey(left).localeCompare(queueKey(right), 'en');
};

const cleanupQueues = (state) => {
  const active = new Set(state.reservations.map((reservation) => queueKey(reservation.identity)));
  state.queues = state.queues.filter((entry) => entry.pending.length > 0 || active.has(queueKey(entry)));
};

const publicReservation = (reservation) => cloneFrozen(reservation);

const dispatchState = (state, { now, createReservationToken }) => {
  if (state.pendingRuntimeGeneration !== null) {
    return { changed: false, result: { status: 'runtime_switch_pending', grants: [] } };
  }
  const grants = [];
  const counts = activeCounts(state);
  while (counts.total < state.effectiveTotalCapacity) {
    const eligible = state.queues.filter((entry) => entry.pending.length > 0
      && projectAdmission(state, entry.projectId) === 'open'
      && counts.lanes.get(entry.lane) < IMAGEGEN_LANE_CAPACITY);
    if (eligible.length === 0) break;
    eligible.sort(compareFairQueues);
    const selected = eligible[0];
    const request = selected.pending.shift();
    const grantedSequence = nextSequence(state);
    const reservationToken = createReservationToken();
    if (typeof reservationToken !== 'string' || !RESERVATION_TOKEN.test(reservationToken)
      || state.reservations.some((entry) => entry.reservationToken === reservationToken)
      || state.abortedReservations.some((entry) => entry.reservationToken === reservationToken)
      || state.turnClosedReservations.some((entry) => entry.reservationToken === reservationToken)
      || state.releasedReservations.some((entry) => entry.reservationToken === reservationToken)) {
      fail('IMAGEGEN_RESERVATION_TOKEN_INVALID', 'reservation token factory returned an invalid or reused token');
    }
    // `identity.slot` is a project-owned claim fence (1..4). The scheduler
    // preserves it verbatim: reservationToken and grantedSequence are
    // scheduler-owned admission evidence, never a source for the claim slot.
    const reservation = {
      reservationToken,
      identity: request.identity,
      grantedSequence,
      grantedAt: currentTimestamp(now)
    };
    state.reservations.push(reservation);
    selected.lastGrantedSequence = grantedSequence;
    counts.total += 1;
    counts.lanes.set(selected.lane, counts.lanes.get(selected.lane) + 1);
    grants.push(publicReservation(reservation));
  }
  cleanupQueues(state);
  return {
    changed: grants.length > 0,
    result: {
      status: grants.length > 0
        ? 'granted'
        : counts.total >= state.effectiveTotalCapacity ? 'global_capacity_full' : 'idle',
      grants
    }
  };
};

const dispatchWithoutConsumingCloseHeadroom = (state, dependencies) => {
  try {
    const candidate = clone(state);
    const outcome = dispatchState(candidate, dependencies);
    if (!outcome.changed) return outcome;
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8')
      <= MAX_STATE_BYTES - CLOSE_HEADROOM_BYTES) {
      Object.assign(state, candidate);
      return outcome;
    }
    return {
      changed: false,
      result: { status: 'maintenance_deferred', grants: [] }
    };
  } catch (error) {
    return {
      changed: false,
      result: {
        status: 'dispatch_failed',
        grants: [],
        errorCode: typeof error?.code === 'string'
          ? error.code
          : 'IMAGEGEN_REPLACEMENT_DISPATCH_FAILED'
      }
    };
  }
};

const sameIdentity = (left, right) => identityKey(left) === identityKey(right);

const assertRuntimeMatches = (state, runtimeGeneration) => {
  assertRuntimeGeneration(runtimeGeneration);
  if (runtimeGeneration !== state.runtimeGeneration) {
    fail('RUNTIME_GENERATION_MISMATCH', 'request belongs to another runtime generation', {
      actual: runtimeGeneration,
      expected: state.runtimeGeneration
    });
  }
};

const assertCurrentRuntime = (state, runtimeGeneration) => {
  assertRuntimeMatches(state, runtimeGeneration);
  if (state.pendingRuntimeGeneration !== null) {
    fail('RUNTIME_GENERATION_SWITCH_PENDING', 'runtime generation is draining before an atomic switch', {
      current: state.runtimeGeneration,
      pending: state.pendingRuntimeGeneration
    });
  }
};

const normalizeReservationToken = (value) => {
  if (typeof value !== 'string' || !RESERVATION_TOKEN.test(value)) {
    throw new TypeError('reservationToken is invalid');
  }
  return value;
};

const normalizeTurnIdentity = (value) => {
  assertExactRecord(value, TURN_IDENTITY_KEYS, 'turn identity');
  return Object.freeze({
    threadId: assertIdentifier(value.threadId, 'threadId'),
    turnId: assertIdentifier(value.turnId, 'turnId')
  });
};

const normalizeItemIdentity = (value) => {
  assertExactRecord(value, ITEM_IDENTITY_KEYS, 'ImageGen item identity');
  return Object.freeze({ itemId: assertIdentifier(value.itemId, 'itemId') });
};

const hasTurnIdentityConflict = (state, reservation, turnIdentity) => {
  const requestedKey = JSON.stringify(TURN_IDENTITY_KEYS.map((key) => turnIdentity[key]));
  return [
    ...state.reservations.filter((entry) => entry !== reservation),
    ...state.turnClosedReservations,
    ...state.releasedReservations
  ].some((entry) => turnIdentityKey(entry.identity) === requestedKey);
};

const hasInvocationIdentityConflict = (state, reservation, invocationIdentity) => {
  const requestedKey = JSON.stringify(
    INVOCATION_IDENTITY_KEYS.map((key) => invocationIdentity[key])
  );
  return [
    ...state.reservations.filter((entry) => entry !== reservation),
    ...state.releasedReservations
  ].some((entry) => entry.identity.itemId !== null
    && invocationIdentityKey(entry.identity) === requestedKey);
};

/**
 * Persistent account-wide ImageGen capacity/fairness primitive.
 *
 * FOUNDATION ONLY: this module is intentionally not composed into any current
 * production supervisor and does not dispatch App Server turns. Callers first
 * enqueue exact claim identities, then consume grants returned by dispatch or
 * release. The least-recently-served `(projectId,lane)` key is selected on each
 * grant, which is the persisted form of the round-robin cursor: every eligible
 * key receives at most one grant before a served key can begin another round.
 */
export const openImagegenGlobalScheduler = async ({
  applicationStateRoot,
  accountIdentityHash,
  initialRuntimeGeneration,
  initialEffectiveTotalCapacity = IMAGEGEN_MIN_TOTAL_CAPACITY,
  now = () => new Date(),
  createReservationToken = () => randomUUID()
} = {}) => {
  const root = validateApplicationStateRoot(applicationStateRoot);
  if (typeof accountIdentityHash !== 'string' || !ACCOUNT_IDENTITY_HASH.test(accountIdentityHash)) {
    throw new TypeError('accountIdentityHash must be a lowercase SHA-256 hex digest');
  }
  assertRuntimeGeneration(initialRuntimeGeneration, 'initialRuntimeGeneration');
  assertCapacity(initialEffectiveTotalCapacity);
  if (typeof now !== 'function' || typeof createReservationToken !== 'function') {
    throw new TypeError('ImageGen scheduler dependencies are invalid');
  }
  await assertPlainPath(root, 'directory', 'application state root');
  const storageRoot = resolve(await realpath(root));
  const target = join(
    storageRoot,
    'state',
    'imagegen-capacity',
    `${accountIdentityHash}.v1.json`
  );

  const readCurrent = async () => {
    await ensureStateLocation({ applicationStateRoot: storageRoot, target });
    let text;
    try {
      text = await readFile(target, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') {
        fail('IMAGEGEN_CAPACITY_STATE_MISSING', 'ImageGen global capacity state disappeared');
      }
      fail('IMAGEGEN_CAPACITY_STATE_READ_FAILED', 'ImageGen global capacity state cannot be read', null, error);
    }
    return parseState(text, accountIdentityHash);
  };

  const persist = async (state) => {
    const validated = validateState(state, accountIdentityHash);
    if (Buffer.byteLength(JSON.stringify(validated), 'utf8') > MAX_STATE_BYTES) {
      fail(
        'IMAGEGEN_CAPACITY_STATE_TOO_LARGE',
        'ImageGen global capacity state exceeds its safe write limit'
      );
    }
    await ensureStateLocation({ applicationStateRoot: storageRoot, target });
    try {
      await writeJsonFileAtomic(target, validated);
    } catch (error) {
      fail('IMAGEGEN_CAPACITY_STATE_WRITE_FAILED', 'ImageGen global capacity state cannot be saved', null, error);
    }
  };

  await withTargetLock(target, async () => {
    await ensureStateLocation({ applicationStateRoot: storageRoot, target });
    try {
      const text = await readFile(target, 'utf8');
      parseState(text, accountIdentityHash);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      await persist(newState({
        accountIdentityHash,
        runtimeGeneration: initialRuntimeGeneration,
        effectiveTotalCapacity: initialEffectiveTotalCapacity
      }));
    }
  });

  const mutate = (operation) => withTargetLock(target, async () => {
    const state = await readCurrent();
    const outcome = await operation(state);
    if (!isRecord(outcome) || typeof outcome.changed !== 'boolean' || !('result' in outcome)) {
      throw new TypeError('scheduler mutation returned an invalid outcome');
    }
    if (outcome.changed) await persist(state);
    return cloneFrozen(outcome.result);
  });

  const enqueue = (input) => mutate(async (state) => {
    const identity = normalizeIdentity(input, { invocation: 'unbound' });
    assertRuntimeMatches(state, identity.runtimeGeneration);
    const exactKey = identityKey(identity);
    const fenceKey = claimFenceKey(identity);
    const existingReservation = state.reservations.find(
      (entry) => admissionIdentityKey(entry.identity) === exactKey
    );
    if (existingReservation) {
      return {
        changed: false,
        result: { status: 'already_reserved', reservation: publicReservation(existingReservation) }
      };
    }
    const existingRequest = state.queues
      .flatMap((entry) => entry.pending)
      .find((entry) => identityKey(entry.identity) === exactKey);
    if (existingRequest) {
      return { changed: false, result: { status: 'already_queued', reservation: null } };
    }
    if (state.withdrawalJournal.some(
      (entry) => entry.identities.some((candidate) => claimFenceKey(candidate) === fenceKey)
    )) {
      fail(
        'CLAIM_RESERVATION_WITHDRAWN',
        'withdrawn claim identity cannot reserve capacity again'
      );
    }
    if (state.abortedReservations.some(
      (entry) => claimFenceKey(entry.identity) === fenceKey
    )) {
      fail('CLAIM_RESERVATION_RETIRED', 'aborted claim identity cannot reserve capacity again');
    }
    if (state.turnClosedReservations.some(
      (entry) => claimFenceKey(entry.identity) === fenceKey
    )) {
      fail('CLAIM_RESERVATION_RETIRED', 'closed turn claim identity cannot reserve capacity again');
    }
    if (state.releasedReservations.some(
      (entry) => claimFenceKey(entry.identity) === fenceKey
    )) {
      fail('CLAIM_RESERVATION_RETIRED', 'released claim identity cannot reserve capacity again');
    }
    assertCurrentRuntime(state, identity.runtimeGeneration);
    const admission = projectAdmission(state, identity.projectId);
    if (admission !== 'open') {
      fail('PROJECT_IMAGEGEN_ADMISSION_BLOCKED', 'project is not allowed to claim new ImageGen capacity', {
        projectId: identity.projectId,
        state: admission
      });
    }
    const itemKey = queueItemKey(identity);
    const liveConflict = [
      ...state.reservations.map((entry) => entry.identity),
      ...state.queues.flatMap((entry) => entry.pending.map((pending) => pending.identity))
    ].find((entry) => queueItemKey(entry) === itemKey);
    if (liveConflict) {
      fail('QUEUE_ITEM_ALREADY_CLAIMED', 'queue item already has a different live claim', {
        projectId: identity.projectId,
        lane: identity.lane,
        claimId: identity.claimId
      });
    }
    const key = queueKey(identity);
    let queue = state.queues.find((entry) => queueKey(entry) === key);
    if (!queue) {
      queue = {
        projectId: identity.projectId,
        lane: identity.lane,
        lastGrantedSequence: null,
        pending: []
      };
      state.queues.push(queue);
    }
    queue.pending.push({
      identity,
      requestedSequence: nextSequence(state),
      requestedAt: currentTimestamp(now)
    });
    assertCloseHeadroom(
      state,
      'capacity history reached its safe admission limit; active reservations may still close'
    );
    return { changed: true, result: { status: 'queued', reservation: null } };
  });

  const dispatch = (input) => {
    assertExactRecord(input, ['runtimeGeneration'], 'dispatch input');
    return mutate(async (state) => {
      assertCurrentRuntime(state, input.runtimeGeneration);
      const outcome = dispatchState(state, { now, createReservationToken });
      if (outcome.changed) {
        assertCloseHeadroom(state, 'dispatch is deferred to preserve reservation close headroom');
      }
      return outcome;
    });
  };

  const bindTurnIdentity = (input) => {
    assertExactRecord(
      input,
      ['admissionIdentity', 'reservationToken', 'turnIdentity'],
      'turn identity binding input'
    );
    const reservationToken = normalizeReservationToken(input.reservationToken);
    const admissionIdentity = normalizeIdentity(input.admissionIdentity, { invocation: 'unbound' });
    const turnIdentity = normalizeTurnIdentity(input.turnIdentity);
    return mutate(async (state) => {
      const reservation = state.reservations.find(
        (entry) => entry.reservationToken === reservationToken
      );
      if (!reservation) {
        const closed = state.turnClosedReservations.find(
          (entry) => entry.reservationToken === reservationToken
        );
        if (closed
          && admissionIdentityKey(closed.identity) === identityKey(admissionIdentity)
          && TURN_IDENTITY_KEYS.every((key) => closed.identity[key] === turnIdentity[key])) {
          fail('IMAGEGEN_TURN_ALREADY_CLOSED_WITHOUT_IMAGE', 'turn was already closed without an ImageGen item');
        }
        fail('IMAGEGEN_RESERVATION_NOT_FOUND', 'reservation token is not active');
      }
      if (admissionIdentityKey(reservation.identity) !== identityKey(admissionIdentity)) {
        fail('IMAGEGEN_RESERVATION_IDENTITY_MISMATCH', 'reservation admission identity does not match');
      }
      const phase = invocationPhaseOf(reservation.identity);
      if (phase !== 'admission') {
        if (!TURN_IDENTITY_KEYS.every((key) => reservation.identity[key] === turnIdentity[key])) {
          fail(
            'IMAGEGEN_INVOCATION_IDENTITY_ALREADY_BOUND',
            'reservation turn identity cannot be rebound'
          );
        }
        return {
          changed: false,
          result: { status: 'already_turn_bound', reservation: publicReservation(reservation) }
        };
      }
      if (hasTurnIdentityConflict(state, reservation, turnIdentity)) {
        fail('IMAGEGEN_TURN_IDENTITY_CONFLICT', 'turn identity is already bound to another claim');
      }
      reservation.identity = Object.freeze({
        ...reservation.identity,
        ...turnIdentity
      });
      return {
        changed: true,
        result: { status: 'turn_bound', reservation: publicReservation(reservation) }
      };
    });
  };

  const bindImageIdentity = (input) => {
    assertExactRecord(
      input,
      ['itemIdentity', 'reservationToken', 'turnBoundIdentity'],
      'ImageGen item identity binding input'
    );
    const reservationToken = normalizeReservationToken(input.reservationToken);
    const turnBoundIdentity = normalizeIdentity(
      input.turnBoundIdentity,
      { invocation: 'turn-bound' }
    );
    const itemIdentity = normalizeItemIdentity(input.itemIdentity);
    return mutate(async (state) => {
      const reservation = state.reservations.find(
        (entry) => entry.reservationToken === reservationToken
      );
      if (!reservation) {
        const closed = state.turnClosedReservations.find(
          (entry) => entry.reservationToken === reservationToken
        );
        if (closed && sameIdentity(closed.identity, turnBoundIdentity)) {
          fail('IMAGEGEN_TURN_ALREADY_CLOSED_WITHOUT_IMAGE', 'turn was already closed without an ImageGen item');
        }
        if (state.abortedReservations.some((entry) => entry.reservationToken === reservationToken)) {
          fail('IMAGEGEN_RESERVATION_ABORTED', 'unstarted reservation was already aborted');
        }
        if (state.releasedReservations.some((entry) => entry.reservationToken === reservationToken)) {
          fail('IMAGEGEN_RESERVATION_ALREADY_RELEASED', 'reservation was already released');
        }
        fail('IMAGEGEN_RESERVATION_NOT_FOUND', 'reservation token is not active');
      }
      const phase = invocationPhaseOf(reservation.identity);
      if (phase === 'admission') {
        fail('IMAGEGEN_TURN_IDENTITY_NOT_BOUND', 'turn identity must be bound before an ImageGen item');
      }
      if (admissionIdentityKey(reservation.identity) !== admissionIdentityKey(turnBoundIdentity)
        || !TURN_IDENTITY_KEYS.every(
          (key) => reservation.identity[key] === turnBoundIdentity[key]
        )) {
        fail('IMAGEGEN_RESERVATION_IDENTITY_MISMATCH', 'turn-bound reservation identity does not match');
      }
      if (phase === 'image-bound') {
        if (reservation.identity.itemId !== itemIdentity.itemId) {
          fail(
            'IMAGEGEN_INVOCATION_IDENTITY_ALREADY_BOUND',
            'reservation ImageGen item identity cannot be rebound'
          );
        }
        return {
          changed: false,
          result: { status: 'already_image_bound', reservation: publicReservation(reservation) }
        };
      }
      const invocationIdentity = { ...turnBoundIdentity, ...itemIdentity };
      if (hasInvocationIdentityConflict(state, reservation, invocationIdentity)) {
        fail(
          'IMAGEGEN_INVOCATION_IDENTITY_CONFLICT',
          'invocation identity is already bound to another claim'
        );
      }
      reservation.identity = Object.freeze(invocationIdentity);
      return {
        changed: true,
        result: { status: 'image_bound', reservation: publicReservation(reservation) }
      };
    });
  };

  // Compatibility API: real thread/turn/item IDs atomically traverse both
  // monotonic binding steps; no intermediate or derived item identity is synthesized.
  const bindInvocationIdentity = (input) => {
    assertExactRecord(
      input,
      ['admissionIdentity', 'invocationIdentity', 'reservationToken'],
      'invocation identity binding input'
    );
    assertExactRecord(
      input.invocationIdentity,
      INVOCATION_IDENTITY_KEYS,
      'invocation identity'
    );
    const reservationToken = normalizeReservationToken(input.reservationToken);
    const admissionIdentity = normalizeIdentity(input.admissionIdentity, { invocation: 'unbound' });
    const invocationIdentity = {
      threadId: assertIdentifier(input.invocationIdentity.threadId, 'threadId'),
      turnId: assertIdentifier(input.invocationIdentity.turnId, 'turnId'),
      itemId: assertIdentifier(input.invocationIdentity.itemId, 'itemId')
    };
    return mutate(async (state) => {
      const reservation = state.reservations.find(
        (entry) => entry.reservationToken === reservationToken
      );
      if (!reservation) {
        const closed = state.turnClosedReservations.find(
          (entry) => entry.reservationToken === reservationToken
        );
        if (closed
          && admissionIdentityKey(closed.identity) === identityKey(admissionIdentity)
          && TURN_IDENTITY_KEYS.every((key) => closed.identity[key] === invocationIdentity[key])) {
          fail('IMAGEGEN_TURN_ALREADY_CLOSED_WITHOUT_IMAGE', 'turn was already closed without an ImageGen item');
        }
        fail('IMAGEGEN_RESERVATION_NOT_FOUND', 'reservation token is not active');
      }
      if (admissionIdentityKey(reservation.identity) !== identityKey(admissionIdentity)) {
        fail(
          'IMAGEGEN_RESERVATION_IDENTITY_MISMATCH',
          'reservation admission identity does not match'
        );
      }
      const phase = invocationPhaseOf(reservation.identity);
      if (phase === 'image-bound') {
        const alreadyBound = INVOCATION_IDENTITY_KEYS.every(
          (key) => reservation.identity[key] === invocationIdentity[key]
        );
        if (!alreadyBound) {
          fail(
            'IMAGEGEN_INVOCATION_IDENTITY_ALREADY_BOUND',
            'reservation invocation identity cannot be rebound'
          );
        }
        return {
          changed: false,
          result: { status: 'already_bound', reservation: publicReservation(reservation) }
        };
      }
      if (phase === 'turn-bound'
        && !TURN_IDENTITY_KEYS.every(
          (key) => reservation.identity[key] === invocationIdentity[key]
        )) {
        fail(
          'IMAGEGEN_INVOCATION_IDENTITY_ALREADY_BOUND',
          'reservation turn identity cannot be rebound'
        );
      }
      if (phase === 'admission'
        && hasTurnIdentityConflict(state, reservation, invocationIdentity)) {
        fail('IMAGEGEN_TURN_IDENTITY_CONFLICT', 'turn identity is already bound to another claim');
      }
      if (hasInvocationIdentityConflict(state, reservation, invocationIdentity)) {
        fail(
          'IMAGEGEN_INVOCATION_IDENTITY_CONFLICT',
          'invocation identity is already bound to another claim'
        );
      }
      reservation.identity = Object.freeze({
        ...reservation.identity,
        ...invocationIdentity
      });
      return {
        changed: true,
        result: { status: 'bound', reservation: publicReservation(reservation) }
      };
    });
  };

  const abortUnboundReservation = (input) => {
    assertExactRecord(
      input,
      ['admissionIdentity', 'reasonCode', 'reservationToken'],
      'unbound reservation abort input'
    );
    const reservationToken = normalizeReservationToken(input.reservationToken);
    const admissionIdentity = normalizeIdentity(input.admissionIdentity, { invocation: 'unbound' });
    const reasonCode = assertIdentifier(input.reasonCode, 'reasonCode');
    return mutate(async (state) => {
      const activeIndex = state.reservations.findIndex(
        (entry) => entry.reservationToken === reservationToken
      );
      if (activeIndex < 0) {
        const aborted = state.abortedReservations.find(
          (entry) => entry.reservationToken === reservationToken
        );
        if (aborted) {
          if (!sameIdentity(aborted.identity, admissionIdentity)
            || aborted.reasonCode !== reasonCode) {
            fail('IMAGEGEN_RESERVATION_IDENTITY_MISMATCH', 'aborted token identity does not match');
          }
          return {
            changed: false,
            result: {
              status: 'already_aborted',
              grants: [],
              runtimeSwitch: state.pendingRuntimeGeneration === null
                ? null
                : { status: 'waiting', nextRuntimeGeneration: state.pendingRuntimeGeneration }
            }
          };
        }
        const closed = state.turnClosedReservations.find(
          (entry) => entry.reservationToken === reservationToken
        );
        if (closed) {
          if (admissionIdentityKey(closed.identity) !== identityKey(admissionIdentity)) {
            fail('IMAGEGEN_RESERVATION_IDENTITY_MISMATCH', 'closed token identity does not match');
          }
          fail(
            'IMAGEGEN_TURN_ALREADY_CLOSED_WITHOUT_IMAGE',
            'started turn cannot be replayed as an unstarted abort'
          );
        }
        if (state.releasedReservations.some(
          (entry) => entry.reservationToken === reservationToken
        )) {
          fail('IMAGEGEN_RESERVATION_ALREADY_RELEASED', 'bound reservation cannot be aborted');
        }
        fail('IMAGEGEN_RESERVATION_NOT_FOUND', 'reservation token is unknown');
      }
      const reservation = state.reservations[activeIndex];
      if (admissionIdentityKey(reservation.identity) !== identityKey(admissionIdentity)) {
        fail('IMAGEGEN_RESERVATION_IDENTITY_MISMATCH', 'active token identity does not match');
      }
      if (reservation.identity.threadId !== null) {
        fail(
          'IMAGEGEN_INVOCATION_IDENTITY_ALREADY_BOUND',
          'started turn must close through no-image evidence or exact image release, never unstarted abort'
        );
      }
      state.reservations.splice(activeIndex, 1);
      state.abortedReservations.push({
        reservationToken,
        identity: admissionIdentity,
        reasonCode,
        abortedAt: currentTimestamp(now)
      });
      cleanupQueues(state);
      let runtimeSwitch = null;
      if (state.pendingRuntimeGeneration !== null && state.reservations.length === 0) {
        const previousRuntimeGeneration = state.runtimeGeneration;
        state.runtimeGeneration = state.pendingRuntimeGeneration;
        state.pendingRuntimeGeneration = null;
        runtimeSwitch = {
          status: 'completed',
          previousRuntimeGeneration,
          runtimeGeneration: state.runtimeGeneration
        };
      } else if (state.pendingRuntimeGeneration !== null) {
        runtimeSwitch = {
          status: 'waiting',
          nextRuntimeGeneration: state.pendingRuntimeGeneration,
          activeReservations: state.reservations.length
        };
      }
      const dispatched = state.pendingRuntimeGeneration === null
        ? dispatchWithoutConsumingCloseHeadroom(state, { now, createReservationToken })
        : { result: { grants: [] } };
      return {
        changed: true,
        result: {
          status: 'aborted',
          grants: dispatched.result.grants,
          dispatchStatus: dispatched.result.status ?? 'runtime_switch_pending',
          dispatchErrorCode: dispatched.result.errorCode ?? null,
          runtimeSwitch
        }
      };
    });
  };

  const closeTurnWithoutImage = (input) => {
    assertExactRecord(
      input,
      ['evidence', 'reservationToken', 'turnBoundIdentity'],
      'turn-without-image closure input'
    );
    const reservationToken = normalizeReservationToken(input.reservationToken);
    const turnBoundIdentity = normalizeIdentity(
      input.turnBoundIdentity,
      { invocation: 'turn-bound' }
    );
    const evidence = normalizeTurnWithoutImageEvidence(input.evidence);
    if (evidence.runtimeGeneration !== turnBoundIdentity.runtimeGeneration
      || evidence.threadId !== turnBoundIdentity.threadId
      || evidence.turnId !== turnBoundIdentity.turnId) {
      throw new TypeError('turn-without-image evidence does not match the turn-bound identity');
    }
    return mutate(async (state) => {
      const activeIndex = state.reservations.findIndex(
        (entry) => entry.reservationToken === reservationToken
      );
      if (activeIndex < 0) {
        const closed = state.turnClosedReservations.find(
          (entry) => entry.reservationToken === reservationToken
        );
        if (closed) {
          if (!sameIdentity(closed.identity, turnBoundIdentity)
            || closed.evidence.evidenceFingerprint !== evidence.evidenceFingerprint) {
            fail(
              'IMAGEGEN_TURN_CLOSURE_CONFLICT',
              'closed turn token cannot be replayed with different identity or evidence'
            );
          }
          return {
            changed: false,
            result: {
              status: 'already_closed_without_image',
              closure: cloneFrozen(closed),
              grants: [],
              runtimeSwitch: state.pendingRuntimeGeneration === null
                ? null
                : { status: 'waiting', nextRuntimeGeneration: state.pendingRuntimeGeneration }
            }
          };
        }
        if (state.abortedReservations.some((entry) => entry.reservationToken === reservationToken)) {
          fail('IMAGEGEN_RESERVATION_ABORTED', 'unstarted reservation was already aborted');
        }
        if (state.releasedReservations.some((entry) => entry.reservationToken === reservationToken)) {
          fail('IMAGEGEN_RESERVATION_ALREADY_RELEASED', 'image-bound reservation was already released');
        }
        fail('IMAGEGEN_RESERVATION_NOT_FOUND', 'reservation token is unknown');
      }
      const reservation = state.reservations[activeIndex];
      const phase = invocationPhaseOf(reservation.identity);
      if (phase === 'admission') {
        fail('IMAGEGEN_TURN_IDENTITY_NOT_BOUND', 'unstarted reservation requires abortUnboundReservation');
      }
      if (admissionIdentityKey(reservation.identity) !== admissionIdentityKey(turnBoundIdentity)
        || !TURN_IDENTITY_KEYS.every(
          (key) => reservation.identity[key] === turnBoundIdentity[key]
        )) {
        fail('IMAGEGEN_RESERVATION_IDENTITY_MISMATCH', 'active turn-bound identity does not match');
      }
      if (phase === 'image-bound') {
        fail(
          'IMAGEGEN_IMAGE_IDENTITY_ALREADY_BOUND',
          'an observed ImageGen item must close through exact release'
        );
      }
      if (state.turnClosedReservations.some(
        (entry) => entry.evidence.evidenceId === evidence.evidenceId
      )) {
        fail(
          'IMAGEGEN_TURN_CLOSURE_EVIDENCE_CONFLICT',
          'turn closure evidenceId is already bound to another reservation'
        );
      }
      const closure = {
        reservationToken,
        identity: turnBoundIdentity,
        closureType: TURN_WITHOUT_IMAGE_CLOSURE_TYPE,
        evidence,
        closedAt: currentTimestamp(now)
      };
      state.reservations.splice(activeIndex, 1);
      state.turnClosedReservations.push(closure);
      cleanupQueues(state);
      let runtimeSwitch = null;
      if (state.pendingRuntimeGeneration !== null && state.reservations.length === 0) {
        const previousRuntimeGeneration = state.runtimeGeneration;
        state.runtimeGeneration = state.pendingRuntimeGeneration;
        state.pendingRuntimeGeneration = null;
        runtimeSwitch = {
          status: 'completed',
          previousRuntimeGeneration,
          runtimeGeneration: state.runtimeGeneration
        };
      } else if (state.pendingRuntimeGeneration !== null) {
        runtimeSwitch = {
          status: 'waiting',
          nextRuntimeGeneration: state.pendingRuntimeGeneration,
          activeReservations: state.reservations.length
        };
      }
      const dispatched = state.pendingRuntimeGeneration === null
        ? dispatchWithoutConsumingCloseHeadroom(state, { now, createReservationToken })
        : { result: { grants: [] } };
      return {
        changed: true,
        result: {
          status: 'closed_without_image',
          closure,
          grants: dispatched.result.grants,
          dispatchStatus: dispatched.result.status ?? 'runtime_switch_pending',
          dispatchErrorCode: dispatched.result.errorCode ?? null,
          runtimeSwitch
        }
      };
    });
  };

  const release = (input) => {
    assertExactRecord(input, ['identity', 'reservationToken'], 'release input');
    const reservationToken = normalizeReservationToken(input.reservationToken);
    const identity = normalizeIdentity(input.identity, { invocation: 'bound' });
    return mutate(async (state) => {
      const activeIndex = state.reservations.findIndex(
        (entry) => entry.reservationToken === reservationToken
      );
      if (activeIndex < 0) {
        const aborted = state.abortedReservations.find(
          (entry) => entry.reservationToken === reservationToken
        );
        if (aborted) {
          if (admissionIdentityKey(identity) !== identityKey(aborted.identity)) {
            fail('IMAGEGEN_RESERVATION_IDENTITY_MISMATCH', 'aborted token identity does not match');
          }
          fail('IMAGEGEN_RESERVATION_ABORTED', 'unbound reservation was already aborted');
        }
        const closed = state.turnClosedReservations.find(
          (entry) => entry.reservationToken === reservationToken
        );
        if (closed) {
          if (admissionIdentityKey(identity) !== admissionIdentityKey(closed.identity)
            || !TURN_IDENTITY_KEYS.every((key) => identity[key] === closed.identity[key])) {
            fail('IMAGEGEN_RESERVATION_IDENTITY_MISMATCH', 'closed token identity does not match');
          }
          fail(
            'IMAGEGEN_TURN_ALREADY_CLOSED_WITHOUT_IMAGE',
            'turn closed without an ImageGen item and cannot be released as image-bound'
          );
        }
        const released = state.releasedReservations.find(
          (entry) => entry.reservationToken === reservationToken
        );
        if (!released) {
          fail('IMAGEGEN_RESERVATION_NOT_FOUND', 'reservation token is unknown');
        }
        if (!sameIdentity(released.identity, identity)) {
          fail('IMAGEGEN_RESERVATION_IDENTITY_MISMATCH', 'released token identity does not match');
        }
        return {
          changed: false,
          result: {
            status: 'already_released',
            grants: [],
            runtimeSwitch: state.pendingRuntimeGeneration === null
              ? null
              : { status: 'waiting', nextRuntimeGeneration: state.pendingRuntimeGeneration }
          }
        };
      }
      const reservation = state.reservations[activeIndex];
      if (!sameIdentity(reservation.identity, identity)) {
        fail('IMAGEGEN_RESERVATION_IDENTITY_MISMATCH', 'active token identity does not match');
      }
      state.reservations.splice(activeIndex, 1);
      state.releasedReservations.push({
        reservationToken,
        identity,
        releasedAt: currentTimestamp(now)
      });
      cleanupQueues(state);
      let runtimeSwitch = null;
      if (state.pendingRuntimeGeneration !== null && state.reservations.length === 0) {
        const previousRuntimeGeneration = state.runtimeGeneration;
        state.runtimeGeneration = state.pendingRuntimeGeneration;
        state.pendingRuntimeGeneration = null;
        runtimeSwitch = {
          status: 'completed',
          previousRuntimeGeneration,
          runtimeGeneration: state.runtimeGeneration
        };
      } else if (state.pendingRuntimeGeneration !== null) {
        runtimeSwitch = {
          status: 'waiting',
          nextRuntimeGeneration: state.pendingRuntimeGeneration,
          activeReservations: state.reservations.length
        };
      }
      const dispatched = state.pendingRuntimeGeneration === null
        ? dispatchWithoutConsumingCloseHeadroom(state, { now, createReservationToken })
        : { changed: false, result: { grants: [] } };
      return {
        changed: true,
        result: {
          status: 'released',
          grants: dispatched.result.grants,
          dispatchStatus: dispatched.result.status ?? 'runtime_switch_pending',
          dispatchErrorCode: dispatched.result.errorCode ?? null,
          runtimeSwitch
        }
      };
    });
  };

  const setProjectAdmission = (input) => {
    assertExactRecord(
      input,
      ['operationId', 'projectId', 'runtimeGeneration', 'state'],
      'project admission input'
    );
    const operationId = assertIdentifier(input.operationId, 'operationId');
    const projectId = assertIdentifier(input.projectId, 'projectId');
    const runtimeGeneration = assertRuntimeGeneration(input.runtimeGeneration);
    if (!PROJECT_ADMISSION_SET.has(input.state)) {
      throw new TypeError('project admission state is unsupported');
    }
    return mutate(async (state) => {
      const existingOperation = state.withdrawalJournal.find(
        (entry) => entry.operationId === operationId
      );
      if (existingOperation) {
        if (existingOperation.kind !== 'project_admission'
          || existingOperation.projectId !== projectId
          || existingOperation.runtimeGeneration !== runtimeGeneration
          || existingOperation.nextState !== input.state) {
          fail('WITHDRAWAL_OPERATION_CONFLICT', 'operationId is bound to another withdrawal');
        }
        return {
          changed: false,
          result: {
            operationId,
            status: existingOperation.nextState,
            previousState: existingOperation.previousState,
            removedPending: existingOperation.identities.length,
            removedPendingClaims: existingOperation.identities,
            activeReservations: state.reservations.filter(
              (entry) => entry.identity.projectId === projectId
            ).length,
            grants: []
          }
        };
      }
      assertRuntimeMatches(state, runtimeGeneration);
      if (state.pendingRuntimeGeneration !== null && input.state === 'open') {
        fail(
          'RUNTIME_GENERATION_SWITCH_PENDING',
          'project admission cannot reopen while runtime generation is draining',
          {
            current: state.runtimeGeneration,
            pending: state.pendingRuntimeGeneration
          }
        );
      }
      const before = projectAdmission(state, projectId);
      const index = state.projectAdmissions.findIndex((entry) => entry.projectId === projectId);
      if (input.state === 'open') {
        if (index >= 0) state.projectAdmissions.splice(index, 1);
      } else {
        const next = { projectId, state: input.state, updatedAt: currentTimestamp(now) };
        if (index >= 0) state.projectAdmissions[index] = next;
        else state.projectAdmissions.push(next);
      }
      const removedPendingClaims = [];
      if (input.state !== 'open') {
        for (const queue of state.queues) {
          if (queue.projectId !== projectId) continue;
          removedPendingClaims.push(...queue.pending.map((entry) => entry.identity));
          queue.pending = [];
        }
      }
      cleanupQueues(state);
      if (removedPendingClaims.length > 0) {
        state.withdrawalJournal.push({
          operationId,
          kind: 'project_admission',
          projectId,
          runtimeGeneration,
          previousState: before,
          nextState: input.state,
          createdAt: currentTimestamp(now),
          acknowledgedAt: null,
          identities: removedPendingClaims
        });
      }
      const dispatched = dispatchState(state, { now, createReservationToken });
      assertCloseHeadroom(
        state,
        'project admission change is deferred to preserve reservation close headroom'
      );
      return {
        changed: before !== input.state || removedPendingClaims.length > 0 || dispatched.changed,
        result: {
          operationId,
          status: input.state,
          previousState: before,
          removedPending: removedPendingClaims.length,
          removedPendingClaims,
          activeReservations: state.reservations.filter(
            (entry) => entry.identity.projectId === projectId
          ).length,
          grants: dispatched.result.grants
        }
      };
    });
  };

  const setEffectiveTotalCapacity = (input) => {
    assertExactRecord(
      input,
      ['effectiveTotalCapacity', 'runtimeGeneration'],
      'effective capacity input'
    );
    const capacity = assertCapacity(input.effectiveTotalCapacity);
    return mutate(async (state) => {
      assertCurrentRuntime(state, input.runtimeGeneration);
      const previous = state.effectiveTotalCapacity;
      state.effectiveTotalCapacity = capacity;
      const dispatched = dispatchState(state, { now, createReservationToken });
      assertCloseHeadroom(
        state,
        'capacity update is deferred to preserve reservation close headroom'
      );
      return {
        changed: previous !== capacity || dispatched.changed,
        result: {
          status: 'updated',
          previousEffectiveTotalCapacity: previous,
          effectiveTotalCapacity: capacity,
          activeReservations: state.reservations.length,
          grants: dispatched.result.grants
        }
      };
    });
  };

  const switchRuntimeGeneration = (input) => {
    assertExactRecord(
      input,
      ['expectedRuntimeGeneration', 'nextRuntimeGeneration', 'operationId'],
      'runtime switch input'
    );
    const operationId = assertIdentifier(input.operationId, 'operationId');
    const expected = assertRuntimeGeneration(
      input.expectedRuntimeGeneration,
      'expectedRuntimeGeneration'
    );
    const next = assertRuntimeGeneration(input.nextRuntimeGeneration, 'nextRuntimeGeneration');
    if (expected === next) throw new TypeError('runtime generation switch must change generation');
    return mutate(async (state) => {
      const existingOperation = state.withdrawalJournal.find(
        (entry) => entry.operationId === operationId
      );
      if (existingOperation) {
        if (existingOperation.kind !== 'runtime_generation_switch'
          || existingOperation.projectId !== null
          || existingOperation.previousState !== expected
          || existingOperation.nextState !== next) {
          fail('WITHDRAWAL_OPERATION_CONFLICT', 'operationId is bound to another withdrawal');
        }
        const completed = state.runtimeGeneration === next
          && state.pendingRuntimeGeneration === null;
        const waiting = state.runtimeGeneration === expected
          && state.pendingRuntimeGeneration === next;
        if (!completed && !waiting) {
          fail('RUNTIME_GENERATION_SWITCH_CONFLICT', 'persisted switch operation lost its state fence');
        }
        return {
          changed: false,
          result: completed ? {
            operationId,
            status: 'already_switched',
            runtimeGeneration: next,
            droppedPending: existingOperation.identities.length,
            droppedPendingClaims: existingOperation.identities
          } : {
            operationId,
            status: 'waiting',
            runtimeGeneration: expected,
            nextRuntimeGeneration: next,
            activeReservations: state.reservations.length,
            droppedPending: existingOperation.identities.length,
            droppedPendingClaims: existingOperation.identities
          }
        };
      }
      if (state.runtimeGeneration === next && state.pendingRuntimeGeneration === null) {
        return {
          changed: false,
          result: {
            operationId,
            status: 'already_switched',
            runtimeGeneration: next,
            droppedPending: 0,
            droppedPendingClaims: []
          }
        };
      }
      if (state.runtimeGeneration !== expected) {
        fail('RUNTIME_GENERATION_MISMATCH', 'runtime switch expected generation is stale', {
          expected,
          actual: state.runtimeGeneration
        });
      }
      if (state.pendingRuntimeGeneration !== null
        && state.pendingRuntimeGeneration !== next) {
        fail('RUNTIME_GENERATION_SWITCH_CONFLICT', 'another runtime generation switch is pending', {
          pending: state.pendingRuntimeGeneration,
          requested: next
        });
      }
      const droppedPendingClaims = [];
      for (const queue of state.queues) {
        droppedPendingClaims.push(...queue.pending.map((entry) => entry.identity));
        queue.pending = [];
      }
      cleanupQueues(state);
      if (droppedPendingClaims.length > 0) {
        state.withdrawalJournal.push({
          operationId,
          kind: 'runtime_generation_switch',
          projectId: null,
          runtimeGeneration: expected,
          previousState: expected,
          nextState: next,
          createdAt: currentTimestamp(now),
          acknowledgedAt: null,
          identities: droppedPendingClaims
        });
      }
      if (state.reservations.length === 0) {
        state.runtimeGeneration = next;
        state.pendingRuntimeGeneration = null;
        assertCloseHeadroom(
          state,
          'runtime switch is deferred to preserve reservation close headroom'
        );
        return {
          changed: true,
          result: {
            operationId,
            status: 'switched',
            runtimeGeneration: next,
            droppedPending: droppedPendingClaims.length,
            droppedPendingClaims
          }
        };
      }
      state.pendingRuntimeGeneration = next;
      assertCloseHeadroom(
        state,
        'runtime switch is deferred to preserve reservation close headroom'
      );
      return {
        changed: true,
        result: {
          operationId,
          status: 'waiting',
          runtimeGeneration: expected,
          nextRuntimeGeneration: next,
          activeReservations: state.reservations.length,
          droppedPending: droppedPendingClaims.length,
          droppedPendingClaims
        }
      };
    });
  };

  const acknowledgeWithdrawal = (input) => {
    assertExactRecord(input, ['operationId'], 'withdrawal acknowledgement input');
    const operationId = assertIdentifier(input.operationId, 'operationId');
    return mutate(async (state) => {
      const operation = state.withdrawalJournal.find(
        (entry) => entry.operationId === operationId
      );
      if (!operation) fail('WITHDRAWAL_OPERATION_NOT_FOUND', 'withdrawal operation is unknown');
      if (operation.acknowledgedAt !== null) {
        return {
          changed: false,
          result: {
            status: 'already_acknowledged',
            operationId,
            acknowledgedAt: operation.acknowledgedAt,
            identities: operation.identities
          }
        };
      }
      operation.acknowledgedAt = currentTimestamp(now);
      assertCloseHeadroom(
        state,
        'withdrawal acknowledgement is deferred to preserve reservation close headroom'
      );
      return {
        changed: true,
        result: {
          status: 'acknowledged',
          operationId,
          acknowledgedAt: operation.acknowledgedAt,
          identities: operation.identities
        }
      };
    });
  };

  const listPendingWithdrawals = () => withTargetLock(target, async () => {
    const state = await readCurrent();
    return cloneFrozen(state.withdrawalJournal.filter((entry) => entry.acknowledgedAt === null));
  });

  const inspect = () => withTargetLock(target, async () => cloneFrozen(await readCurrent()));

  return Object.freeze({
    enqueue,
    dispatch,
    bindTurnIdentity,
    bindImageIdentity,
    bindInvocationIdentity,
    abortUnboundReservation,
    closeTurnWithoutImage,
    release,
    setProjectAdmission,
    setEffectiveTotalCapacity,
    switchRuntimeGeneration,
    acknowledgeWithdrawal,
    listPendingWithdrawals,
    inspect,
    get statePath() { return target; }
  });
};
