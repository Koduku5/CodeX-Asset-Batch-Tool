import { createHash } from 'node:crypto';

import { normalizeClaimFenceV1 } from '../../engine/scripts/lib/imagegen-claim-contract.mjs';

export const STATE_VERSION = 4;
export const PRE_QUARANTINE_AUTHORITY_STATE_VERSION = 3;
export const PRE_PUBLICATION_PERMIT_STATE_VERSION = 2;
export const LEGACY_STATE_VERSION = 1;
export const LEGACY_MIN_TOTAL_CAPACITY = 4;
export const MAX_STATE_BYTES = 8 * 1024 * 1024;
export const CLOSE_HEADROOM_BYTES = 512 * 1024;
export const ACCOUNT_IDENTITY_HASH = /^[0-9a-f]{64}$/u;
export const RUNTIME_GENERATION = /^[0-9a-f]{32}$/u;
export const RESERVATION_TOKEN = /^[A-Za-z0-9._:-]{8,160}$/u;
export const GENERATION_CONTROL_RUN_ID = /^builtin-run-[a-f0-9]{32}$/u;
export const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u;

export const IMAGEGEN_GLOBAL_LANES = Object.freeze([
  'generation',
  'gallery-revision',
  'gallery-derivation'
]);

export const IMAGEGEN_LANE_CAPACITY = 4;
export const IMAGEGEN_INITIAL_TOTAL_CAPACITY = 4;
export const IMAGEGEN_MIN_TOTAL_CAPACITY = 1;
export const IMAGEGEN_MAX_TOTAL_CAPACITY = 12;
export const IMAGEGEN_AIMD_SUCCESS_THRESHOLD = 4;
export const IMAGEGEN_AIMD_COOLDOWN_MS = 60_000;
export const IMAGEGEN_HISTORY_COMPACTION_LIMIT = 512;

export const IMAGEGEN_TERMINAL_OUTCOMES = Object.freeze([
  'provider_success',
  'provider_rate_limit',
  'local_failure',
  'project_failure',
  'unknown_failure',
  'uncertain_failure'
]);

export const IMAGEGEN_PROJECT_ADMISSION_STATES = Object.freeze([
  'open',
  'paused',
  'cancelling',
  'cancelled',
  'project_integrity_blocked'
]);
export const GENERATION_CONTROL_DESIRED_STATES = Object.freeze([
  'running',
  'paused',
  'cancelled'
]);

export const LANE_SET = new Set(IMAGEGEN_GLOBAL_LANES);
export const PROJECT_ADMISSION_SET = new Set(IMAGEGEN_PROJECT_ADMISSION_STATES);
export const GENERATION_CONTROL_DESIRED_STATE_SET = new Set(
  GENERATION_CONTROL_DESIRED_STATES
);
export const TERMINAL_OUTCOME_SET = new Set(IMAGEGEN_TERMINAL_OUTCOMES);
export const STATE_KEYS = Object.freeze([
  'adaptiveCapacity',
  'abortedReservations',
  'accountIdentityHash',
  'effectiveTotalCapacity',
  'generationControlHeads',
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
export const PRE_GENERATION_CONTROL_STATE_KEYS = Object.freeze(
  STATE_KEYS.filter((key) => key !== 'generationControlHeads')
);
export const V1_STATE_KEYS = Object.freeze(
  PRE_GENERATION_CONTROL_STATE_KEYS.filter((key) => key !== 'adaptiveCapacity')
);
export const LEGACY_V1_STATE_KEYS = Object.freeze(
  V1_STATE_KEYS.filter((key) => key !== 'turnClosedReservations')
);
export const ADAPTIVE_CAPACITY_KEYS = Object.freeze([
  'cooldownUntil',
  'feedbackEpoch',
  'successStreak'
]);
export const IDENTITY_KEYS = Object.freeze([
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
export const INVOCATION_IDENTITY_KEYS = Object.freeze(['threadId', 'turnId', 'itemId']);
export const TURN_IDENTITY_KEYS = Object.freeze(['threadId', 'turnId']);
export const ITEM_IDENTITY_KEYS = Object.freeze(['itemId']);
export const TERMINAL_HISTORY_REFERENCE_KEYS = Object.freeze(['identity', 'reservationToken']);
export const PROJECT_ADMISSION_KEYS = Object.freeze(['projectId', 'state', 'updatedAt']);
export const GENERATION_CONTROL_FENCE_KEYS = Object.freeze([
  'desiredState',
  'revision',
  'runId'
]);
export const GENERATION_CONTROL_HEAD_KEYS = Object.freeze([
  'admissionState',
  'desiredState',
  'projectId',
  'revision',
  'runId',
  'supersededAt',
  'updatedAt'
]);
export const PENDING_KEYS = Object.freeze(['identity', 'requestedAt', 'requestedSequence']);
export const QUEUE_KEYS = Object.freeze([
  'lane',
  'lastGrantedSequence',
  'pending',
  'projectId'
]);
export const RESERVATION_KEYS = Object.freeze([
  'feedbackEpoch',
  'grantedAt',
  'grantedSequence',
  'identity',
  'publicationPermit',
  'reservationToken'
]);
export const V2_RESERVATION_KEYS = Object.freeze(
  RESERVATION_KEYS.filter((key) => key !== 'publicationPermit')
);
export const V1_RESERVATION_KEYS = Object.freeze(
  V2_RESERVATION_KEYS.filter((key) => key !== 'feedbackEpoch')
);
export const PUBLICATION_PERMIT_KEYS = Object.freeze([
  'permitId',
  'pngSha256',
  'preparedAt',
  'quarantineAuthoritySha256',
  'receiptSha256',
  'state'
]);
export const V3_PUBLICATION_PERMIT_KEYS = Object.freeze(
  PUBLICATION_PERMIT_KEYS.filter((key) => key !== 'quarantineAuthoritySha256')
);
export const RELEASED_RESERVATION_KEYS = Object.freeze([
  'feedbackEpoch',
  'identity',
  'outcome',
  'publicationAcknowledgedAt',
  'publicationPermit',
  'quarantineAuthoritySha256',
  'releasedAt',
  'reservationToken'
]);
export const V3_RELEASED_RESERVATION_KEYS = Object.freeze(
  RELEASED_RESERVATION_KEYS.filter(
    (key) => !['publicationAcknowledgedAt', 'quarantineAuthoritySha256'].includes(key)
  )
);
export const V2_RELEASED_RESERVATION_KEYS = Object.freeze(
  V3_RELEASED_RESERVATION_KEYS.filter((key) => key !== 'publicationPermit')
);
export const V1_RELEASED_RESERVATION_KEYS = Object.freeze(
  V2_RELEASED_RESERVATION_KEYS.filter(
    (key) => !['feedbackEpoch', 'outcome'].includes(key)
  )
);
export const ABORTED_RESERVATION_KEYS = Object.freeze([
  'abortedAt',
  'identity',
  'reasonCode',
  'reservationToken'
]);
export const TURN_CLOSED_RESERVATION_KEYS = Object.freeze([
  'closedAt',
  'closureType',
  'evidence',
  'identity',
  'reservationToken'
]);
export const TURN_WITHOUT_IMAGE_EVIDENCE_KEYS = Object.freeze([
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
export const TURN_TERMINAL_STATUSES = new Set([
  'completed',
  'failed',
  'cancelled',
  'interrupted'
]);
export const TURN_EVIDENCE_SOURCES = new Set([
  'app_server_turn_read',
  'app_server_reconciliation'
]);
export const TURN_WITHOUT_IMAGE_EVIDENCE_INPUT_KEYS = Object.freeze([
  'evidenceId',
  'runtimeGeneration',
  'source',
  'terminalStatus',
  'threadId',
  'turnId',
  'verifiedAt'
]);
export const TURN_WITHOUT_IMAGE_CLOSURE_TYPE = 'turn_terminated_without_image';
export const PENDING_WITHDRAWAL_KEYS = Object.freeze([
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

export class ImagegenGlobalSchedulerError extends Error {
  constructor(code, message, details = null, cause = null) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ImagegenGlobalSchedulerError';
    this.code = code;
    this.details = details;
  }
}

export const fail = (code, message, details = null, cause = null) => {
  throw new ImagegenGlobalSchedulerError(code, message, details, cause);
};

export const isRecord = (value) => value !== null
  && typeof value === 'object'
  && !Array.isArray(value);

export const hasExactKeys = (value, keys) => isRecord(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');

export const assertExactRecord = (value, keys, label) => {
  if (!hasExactKeys(value, keys)) {
    throw new TypeError(`${label} must contain exactly: ${keys.join(', ')}`);
  }
};

export const clone = (value) => structuredClone(value);

export const deepFreeze = (value) => {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const entry of Object.values(value)) deepFreeze(entry);
  return Object.freeze(value);
};

export const cloneFrozen = (value) => deepFreeze(clone(value));

export const assertIdentifier = (value, label) => {
  if (typeof value !== 'string' || value.length < 1 || value.length > 256
    || value.trim() !== value || CONTROL_CHARACTER.test(value)) {
    throw new TypeError(`${label} must be a trimmed non-control string of at most 256 characters`);
  }
  return value;
};

export const assertRuntimeGeneration = (value, label = 'runtimeGeneration') => {
  if (typeof value !== 'string' || !RUNTIME_GENERATION.test(value)) {
    throw new TypeError(`${label} must be a lowercase 128-bit hex token`);
  }
  return value;
};

export const normalizeGenerationControlFence = (value) => {
  assertExactRecord(value, GENERATION_CONTROL_FENCE_KEYS, 'generation control fence');
  if (typeof value.runId !== 'string' || !GENERATION_CONTROL_RUN_ID.test(value.runId)) {
    throw new TypeError('generation control runId is invalid');
  }
  if (!Number.isSafeInteger(value.revision) || value.revision < 0) {
    throw new TypeError('generation control revision must be a non-negative safe integer');
  }
  if (!GENERATION_CONTROL_DESIRED_STATE_SET.has(value.desiredState)) {
    throw new TypeError('generation control desiredState is unsupported');
  }
  return Object.freeze({
    runId: value.runId,
    revision: value.revision,
    desiredState: value.desiredState
  });
};

export const assertCapacity = (value) => {
  if (!Number.isSafeInteger(value)
    || value < IMAGEGEN_MIN_TOTAL_CAPACITY
    || value > IMAGEGEN_MAX_TOTAL_CAPACITY) {
    throw new TypeError('effectiveTotalCapacity must be an integer from 1 through 12');
  }
  return value;
};

export const nextFeedbackEpoch = (state) => {
  if (state.adaptiveCapacity.feedbackEpoch >= Number.MAX_SAFE_INTEGER) {
    fail('IMAGEGEN_FEEDBACK_EPOCH_EXHAUSTED', 'ImageGen feedback epoch is exhausted');
  }
  state.adaptiveCapacity.feedbackEpoch += 1;
  return state.adaptiveCapacity.feedbackEpoch;
};

export const resetFeedbackWindow = (state) => {
  nextFeedbackEpoch(state);
  state.adaptiveCapacity.successStreak = 0;
};

export const normalizeTerminalOutcome = (value) => {
  if (!TERMINAL_OUTCOME_SET.has(value)) {
    throw new TypeError(`outcome must be one of: ${IMAGEGEN_TERMINAL_OUTCOMES.join(', ')}`);
  }
  return value;
};

export const normalizeOpaqueIdOrNull = (value, label) => value === null
  ? null
  : assertIdentifier(value, label);

export const normalizeIdentity = (value, { invocation = 'either' } = {}) => {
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

export const invocationPhaseOf = (identity) => {
  if (identity.threadId === null) return 'admission';
  return identity.itemId === null ? 'turn-bound' : 'image-bound';
};

export const identityKey = (identity) => JSON.stringify(IDENTITY_KEYS.map((key) => identity[key]));

export const queueItemKey = (identity) => JSON.stringify([
  identity.projectId,
  identity.projectRootIdentity,
  identity.lane,
  identity.claimId
]);

export const admissionIdentityKey = (identity) => identityKey({
  ...identity,
  threadId: null,
  turnId: null,
  itemId: null
});

export const claimFenceKey = (identity) => JSON.stringify([
  identity.projectId,
  identity.projectRootIdentity,
  identity.lane,
  identity.executionId,
  identity.slot,
  identity.claimId,
  identity.nonce,
  identity.fenceEpoch
]);

export const invocationIdentityKey = (identity) => identity.threadId === null
  ? null
  : JSON.stringify([identity.threadId, identity.turnId, identity.itemId]);

export const turnIdentityKey = (identity) => identity.threadId === null
  ? null
  : JSON.stringify(TURN_IDENTITY_KEYS.map((key) => identity[key]));

export const queueKey = ({ projectId, lane }) => `${JSON.stringify(projectId)}\0${lane}`;

export const isTimestamp = (value) => {
  if (typeof value !== 'string') return false;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) && date.toISOString() === value;
};

export const currentTimestamp = (now) => {
  const value = now();
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.valueOf())) throw new TypeError('now returned an invalid time');
  return date.toISOString();
};

export const turnWithoutImageEvidenceFingerprint = (evidence) => createHash('sha256')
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

export const normalizeTurnWithoutImageEvidence = (value) => {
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

export const assertSequence = (value, label, maximum) => {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    fail('IMAGEGEN_CAPACITY_STATE_INVALID', `${label} is outside the persisted sequence`);
  }
};

export const validatePersistedIdentity = (value, options = undefined) => {
  try {
    return normalizeIdentity(value, options);
  } catch (error) {
    fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted claim identity is invalid', null, error);
  }
};
