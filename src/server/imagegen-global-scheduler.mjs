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

import { writeJsonFileAtomic } from './storage/atomic-json-file.mjs';

import {
  STATE_VERSION,
  PRE_QUARANTINE_AUTHORITY_STATE_VERSION,
  PRE_PUBLICATION_PERMIT_STATE_VERSION,
  LEGACY_STATE_VERSION,
  LEGACY_MIN_TOTAL_CAPACITY,
  MAX_STATE_BYTES,
  CLOSE_HEADROOM_BYTES,
  ACCOUNT_IDENTITY_HASH,
  RUNTIME_GENERATION,
  RESERVATION_TOKEN,
  GENERATION_CONTROL_RUN_ID,
  CONTROL_CHARACTER,
  IMAGEGEN_GLOBAL_LANES,
  IMAGEGEN_LANE_CAPACITY,
  IMAGEGEN_INITIAL_TOTAL_CAPACITY,
  IMAGEGEN_MIN_TOTAL_CAPACITY,
  IMAGEGEN_MAX_TOTAL_CAPACITY,
  IMAGEGEN_AIMD_SUCCESS_THRESHOLD,
  IMAGEGEN_AIMD_COOLDOWN_MS,
  IMAGEGEN_HISTORY_COMPACTION_LIMIT,
  IMAGEGEN_TERMINAL_OUTCOMES,
  IMAGEGEN_PROJECT_ADMISSION_STATES,
  LANE_SET,
  PROJECT_ADMISSION_SET,
  GENERATION_CONTROL_DESIRED_STATE_SET,
  TERMINAL_OUTCOME_SET,
  STATE_KEYS,
  PRE_GENERATION_CONTROL_STATE_KEYS,
  V1_STATE_KEYS,
  LEGACY_V1_STATE_KEYS,
  ADAPTIVE_CAPACITY_KEYS,
  IDENTITY_KEYS,
  INVOCATION_IDENTITY_KEYS,
  TURN_IDENTITY_KEYS,
  ITEM_IDENTITY_KEYS,
  TERMINAL_HISTORY_REFERENCE_KEYS,
  PROJECT_ADMISSION_KEYS,
  GENERATION_CONTROL_HEAD_KEYS,
  PENDING_KEYS,
  QUEUE_KEYS,
  RESERVATION_KEYS,
  V2_RESERVATION_KEYS,
  V1_RESERVATION_KEYS,
  PUBLICATION_PERMIT_KEYS,
  V3_PUBLICATION_PERMIT_KEYS,
  RELEASED_RESERVATION_KEYS,
  V3_RELEASED_RESERVATION_KEYS,
  V2_RELEASED_RESERVATION_KEYS,
  V1_RELEASED_RESERVATION_KEYS,
  ABORTED_RESERVATION_KEYS,
  TURN_CLOSED_RESERVATION_KEYS,
  TURN_WITHOUT_IMAGE_EVIDENCE_KEYS,
  TURN_TERMINAL_STATUSES,
  TURN_EVIDENCE_SOURCES,
  TURN_WITHOUT_IMAGE_EVIDENCE_INPUT_KEYS,
  TURN_WITHOUT_IMAGE_CLOSURE_TYPE,
  PENDING_WITHDRAWAL_KEYS,
  ImagegenGlobalSchedulerError,
  fail,
  isRecord,
  hasExactKeys,
  assertExactRecord,
  clone,
  deepFreeze,
  cloneFrozen,
  assertIdentifier,
  assertRuntimeGeneration,
  normalizeGenerationControlFence,
  assertCapacity,
  nextFeedbackEpoch,
  resetFeedbackWindow,
  normalizeTerminalOutcome,
  normalizeOpaqueIdOrNull,
  normalizeIdentity,
  invocationPhaseOf,
  identityKey,
  queueItemKey,
  admissionIdentityKey,
  claimFenceKey,
  invocationIdentityKey,
  turnIdentityKey,
  queueKey,
  isTimestamp,
  currentTimestamp,
  turnWithoutImageEvidenceFingerprint,
  normalizeTurnWithoutImageEvidence,
  createTurnWithoutImageEvidence,
  assertSequence,
  validatePersistedIdentity
} from './imagegen-global-scheduler-contract.mjs';
import {
  createQuarantineAuthorityReplacement
} from './imagegen-global-scheduler-quarantine-authority.mjs';

export {
  IMAGEGEN_GLOBAL_LANES,
  IMAGEGEN_LANE_CAPACITY,
  IMAGEGEN_INITIAL_TOTAL_CAPACITY,
  IMAGEGEN_MIN_TOTAL_CAPACITY,
  IMAGEGEN_MAX_TOTAL_CAPACITY,
  IMAGEGEN_AIMD_SUCCESS_THRESHOLD,
  IMAGEGEN_AIMD_COOLDOWN_MS,
  IMAGEGEN_HISTORY_COMPACTION_LIMIT,
  IMAGEGEN_TERMINAL_OUTCOMES,
  IMAGEGEN_PROJECT_ADMISSION_STATES,
  ImagegenGlobalSchedulerError,
  createTurnWithoutImageEvidence
};


const targetOperations = new Map();
const PNG_SHA256 = /^[a-f0-9]{64}$/u;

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

const migrateV1State = (value) => {
  if (!isRecord(value) || value.version !== LEGACY_STATE_VERSION) return value;
  let legacy = value;
  if (hasExactKeys(legacy, LEGACY_V1_STATE_KEYS)) {
    legacy = { ...legacy, turnClosedReservations: [] };
  }
  if (!hasExactKeys(legacy, V1_STATE_KEYS)
    || !Number.isSafeInteger(legacy.effectiveTotalCapacity)
    || legacy.effectiveTotalCapacity < LEGACY_MIN_TOTAL_CAPACITY
    || legacy.effectiveTotalCapacity > IMAGEGEN_MAX_TOTAL_CAPACITY
    || !Array.isArray(legacy.reservations)
    || legacy.reservations.some((entry) => !hasExactKeys(entry, V1_RESERVATION_KEYS))
    || !Array.isArray(legacy.releasedReservations)
    || legacy.releasedReservations.some(
      (entry) => !hasExactKeys(entry, V1_RELEASED_RESERVATION_KEYS)
    )
    || !Array.isArray(legacy.withdrawalJournal)
    || legacy.withdrawalJournal.some((entry) => (
      !isRecord(entry)
      || !['project_admission', 'runtime_generation_switch'].includes(entry.kind)
    ))) {
    fail(
      'IMAGEGEN_CAPACITY_STATE_INVALID',
      'ImageGen global capacity state has an invalid legacy v1 envelope'
    );
  }
  return {
    ...legacy,
    version: PRE_PUBLICATION_PERMIT_STATE_VERSION,
    adaptiveCapacity: {
      cooldownUntil: null,
      feedbackEpoch: 0,
      successStreak: 0
    },
    reservations: legacy.reservations.map((entry) => ({ ...entry, feedbackEpoch: 0 })),
    releasedReservations: legacy.releasedReservations.map((entry) => ({
      ...entry,
      feedbackEpoch: 0,
      outcome: null
    }))
  };
};

const migrateGenerationControlState = (value) => (
  isRecord(value)
    && [
      PRE_PUBLICATION_PERMIT_STATE_VERSION,
      PRE_QUARANTINE_AUTHORITY_STATE_VERSION,
      STATE_VERSION
    ].includes(value.version)
    && hasExactKeys(value, PRE_GENERATION_CONTROL_STATE_KEYS)
    ? { ...value, generationControlHeads: [] }
    : value
);

const migrateV2State = (value) => {
  if (!isRecord(value) || value.version !== PRE_PUBLICATION_PERMIT_STATE_VERSION) return value;
  if (!hasExactKeys(value, STATE_KEYS)
    || !Array.isArray(value.reservations)
    || value.reservations.some((entry) => !hasExactKeys(entry, V2_RESERVATION_KEYS))
    || !Array.isArray(value.releasedReservations)
    || value.releasedReservations.some(
      (entry) => !hasExactKeys(entry, V2_RELEASED_RESERVATION_KEYS)
    )) {
    fail(
      'IMAGEGEN_CAPACITY_STATE_INVALID',
      'ImageGen global capacity state has an invalid pre-publication-permit envelope'
    );
  }
  return {
    ...value,
    version: PRE_QUARANTINE_AUTHORITY_STATE_VERSION,
    reservations: value.reservations.map((entry) => ({
      ...entry,
      publicationPermit: null
    })),
    releasedReservations: value.releasedReservations.map((entry) => ({
      ...entry,
      publicationPermit: null
    }))
  };
};

const migrateV3State = (value) => {
  if (!isRecord(value) || value.version !== PRE_QUARANTINE_AUTHORITY_STATE_VERSION) {
    return value;
  }
  if (!hasExactKeys(value, STATE_KEYS)
    || !Array.isArray(value.reservations)
    || value.reservations.some((entry) => (
      !hasExactKeys(entry, RESERVATION_KEYS)
      || (entry.publicationPermit !== null
        && !hasExactKeys(entry.publicationPermit, V3_PUBLICATION_PERMIT_KEYS))
    ))
    || !Array.isArray(value.releasedReservations)
    || value.releasedReservations.some((entry) => (
      !hasExactKeys(entry, V3_RELEASED_RESERVATION_KEYS)
      || (entry.publicationPermit !== null
        && !hasExactKeys(entry.publicationPermit, V3_PUBLICATION_PERMIT_KEYS))
    ))) {
    fail(
      'IMAGEGEN_CAPACITY_STATE_INVALID',
      'ImageGen global capacity state has an invalid pre-quarantine-authority envelope'
    );
  }
  const migratePermit = (permit) => permit === null
    ? null
    : { ...permit, quarantineAuthoritySha256: null };
  return {
    ...value,
    version: STATE_VERSION,
    reservations: value.reservations.map((entry) => ({
      ...entry,
      publicationPermit: migratePermit(entry.publicationPermit)
    })),
    releasedReservations: value.releasedReservations.map((entry) => ({
      ...entry,
      publicationAcknowledgedAt: null,
      publicationPermit: migratePermit(entry.publicationPermit),
      quarantineAuthoritySha256: null
    }))
  };
};

const validateState = (value, expectedAccountIdentityHash) => {
  value = migrateV3State(migrateV2State(migrateGenerationControlState(migrateV1State(value))));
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
    || !hasExactKeys(value.adaptiveCapacity, ADAPTIVE_CAPACITY_KEYS)
    || !Number.isSafeInteger(value.adaptiveCapacity.feedbackEpoch)
    || value.adaptiveCapacity.feedbackEpoch < 0
    || !Number.isSafeInteger(value.adaptiveCapacity.successStreak)
    || value.adaptiveCapacity.successStreak < 0
    || value.adaptiveCapacity.successStreak >= IMAGEGEN_AIMD_SUCCESS_THRESHOLD
    || !(value.adaptiveCapacity.cooldownUntil === null
      || isTimestamp(value.adaptiveCapacity.cooldownUntil))
    || (value.adaptiveCapacity.cooldownUntil !== null
      && (value.adaptiveCapacity.feedbackEpoch < 1
        || value.adaptiveCapacity.successStreak !== 0))
    || !Array.isArray(value.projectAdmissions)
    || !Array.isArray(value.generationControlHeads)
    || !Array.isArray(value.queues)
    || !Array.isArray(value.reservations)
    || !Array.isArray(value.abortedReservations)
    || !Array.isArray(value.releasedReservations)
    || !Array.isArray(value.turnClosedReservations)
    || !Array.isArray(value.withdrawalJournal)) {
    fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'ImageGen global capacity state has an invalid v4 envelope');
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

  const generationControlProjects = new Set();
  const normalizedGenerationControlHeads = [];
  for (const entry of value.generationControlHeads) {
    if (!hasExactKeys(entry, GENERATION_CONTROL_HEAD_KEYS)
      || typeof entry.runId !== 'string'
      || !GENERATION_CONTROL_RUN_ID.test(entry.runId)
      || !Number.isSafeInteger(entry.revision)
      || entry.revision < 0
      || !GENERATION_CONTROL_DESIRED_STATE_SET.has(entry.desiredState)
      || !PROJECT_ADMISSION_SET.has(entry.admissionState)
      || entry.admissionState === 'project_integrity_blocked'
      || !(entry.supersededAt === null || isTimestamp(entry.supersededAt))
      || !isTimestamp(entry.updatedAt)
      || (entry.supersededAt === null
        && ((entry.desiredState === 'running' && entry.admissionState !== 'open')
          || (entry.desiredState === 'paused' && entry.admissionState !== 'paused')
          || (entry.desiredState === 'cancelled'
            && !['cancelling', 'cancelled'].includes(entry.admissionState))))
      || (entry.supersededAt !== null && entry.admissionState !== 'open')) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted generation control head is invalid');
    }
    let projectId;
    try {
      projectId = assertIdentifier(entry.projectId, 'generation control projectId');
    } catch (error) {
      fail(
        'IMAGEGEN_CAPACITY_STATE_INVALID',
        'persisted generation control project identity is invalid',
        null,
        error
      );
    }
    if (generationControlProjects.has(projectId)) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted generation control head is duplicated');
    }
    generationControlProjects.add(projectId);
    normalizedGenerationControlHeads.push({ ...entry, projectId });
  }

  const withdrawalOperationIds = new Set();
  const withdrawnAdmissionIdentities = new Set();
  const normalizedPendingWithdrawals = [];
  for (const entry of value.withdrawalJournal) {
    if (!hasExactKeys(entry, PENDING_WITHDRAWAL_KEYS)
      || !['pending_claim', 'project_admission', 'runtime_generation_switch'].includes(entry.kind)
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
    const runtimeWithdrawal = entry.kind === 'runtime_generation_switch';
    const claimWithdrawal = entry.kind === 'pending_claim';
    if ((projectWithdrawal
      && (typeof entry.projectId !== 'string'
        || !PROJECT_ADMISSION_SET.has(entry.previousState)
        || !PROJECT_ADMISSION_SET.has(entry.nextState)))
      || (runtimeWithdrawal
        && (entry.projectId !== null
          || !RUNTIME_GENERATION.test(entry.previousState)
          || !RUNTIME_GENERATION.test(entry.nextState)
          || entry.runtimeGeneration !== entry.previousState))
      || (claimWithdrawal
        && (typeof entry.projectId !== 'string'
          || entry.previousState !== 'pending'
          || entry.nextState !== 'withdrawn'
          || entry.identities.length !== 1))) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'withdrawal operation states are inconsistent');
    }
    let projectId = null;
    if (projectWithdrawal || claimWithdrawal) {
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
        || (projectWithdrawal && (identity.projectId !== projectId
          || identity.runtimeGeneration !== entry.runtimeGeneration))
        || (runtimeWithdrawal && identity.runtimeGeneration !== entry.previousState)
        || (claimWithdrawal && (identity.projectId !== projectId
          || identity.runtimeGeneration !== entry.runtimeGeneration))) {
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
        || (projectAdmissions.has(projectId)
          && projectAdmissions.get(projectId) !== 'paused')) {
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
      || !Number.isSafeInteger(reservation.feedbackEpoch)
      || reservation.feedbackEpoch < 0
      || reservation.feedbackEpoch > value.adaptiveCapacity.feedbackEpoch
      || !isTimestamp(reservation.grantedAt)) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted active reservation is invalid');
    }
    if (reservation.publicationPermit !== null
      && (!hasExactKeys(reservation.publicationPermit, PUBLICATION_PERMIT_KEYS)
        || reservation.publicationPermit.state !== 'publication_prepared'
        || !RESERVATION_TOKEN.test(reservation.publicationPermit.permitId)
        || !PNG_SHA256.test(reservation.publicationPermit.pngSha256)
        || !PNG_SHA256.test(reservation.publicationPermit.receiptSha256)
        || reservation.publicationPermit.quarantineAuthoritySha256 !== null
        || !isTimestamp(reservation.publicationPermit.preparedAt))) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted publication permit is invalid');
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
    normalizedReservations.push({
      ...reservation,
      identity,
      publicationPermit: reservation.publicationPermit === null
        ? null
        : { ...reservation.publicationPermit }
    });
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
      || !Number.isSafeInteger(released.feedbackEpoch)
      || released.feedbackEpoch < 0
      || released.feedbackEpoch > value.adaptiveCapacity.feedbackEpoch
      || !(released.outcome === null || TERMINAL_OUTCOME_SET.has(released.outcome))
      || (released.outcome === 'provider_rate_limit'
        && released.feedbackEpoch >= value.adaptiveCapacity.feedbackEpoch)
      || !(released.publicationAcknowledgedAt === null
        || isTimestamp(released.publicationAcknowledgedAt))
      || !(released.quarantineAuthoritySha256 === null
        || PNG_SHA256.test(released.quarantineAuthoritySha256))
      || !isTimestamp(released.releasedAt)
      || reservationTokens.has(released.reservationToken)) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted released reservation is invalid');
    }
    if (released.publicationPermit !== null
      && (!hasExactKeys(released.publicationPermit, PUBLICATION_PERMIT_KEYS)
        || released.publicationPermit.state !== 'publication_prepared'
        || !RESERVATION_TOKEN.test(released.publicationPermit.permitId)
        || !PNG_SHA256.test(released.publicationPermit.pngSha256)
        || !PNG_SHA256.test(released.publicationPermit.receiptSha256)
        || !(released.publicationPermit.quarantineAuthoritySha256 === null
          || PNG_SHA256.test(released.publicationPermit.quarantineAuthoritySha256))
        || !isTimestamp(released.publicationPermit.preparedAt)
        || !['provider_success', 'project_failure'].includes(released.outcome))) {
      fail('IMAGEGEN_CAPACITY_STATE_INVALID', 'persisted released publication permit is invalid');
    }
    if ((released.publicationAcknowledgedAt !== null
        && (released.publicationPermit === null
          || released.quarantineAuthoritySha256 !== null))
      || (released.quarantineAuthoritySha256 !== null
        && (released.outcome !== 'project_failure'
          || released.publicationAcknowledgedAt !== null
          || (released.publicationPermit !== null
            && released.publicationPermit.quarantineAuthoritySha256 !== null
            && released.publicationPermit.quarantineAuthoritySha256
              !== released.quarantineAuthoritySha256)))
      || (released.publicationPermit?.quarantineAuthoritySha256 !== null
        && released.publicationPermit?.quarantineAuthoritySha256 !== undefined
        && released.quarantineAuthoritySha256 === null
        && released.outcome !== 'provider_success')) {
      fail(
        'IMAGEGEN_CAPACITY_STATE_INVALID',
        'persisted publication acknowledgement or quarantine authority is inconsistent'
      );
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
    normalizedReleased.push({
      ...released,
      identity,
      publicationPermit: released.publicationPermit === null
        ? null
        : { ...released.publicationPermit }
    });
  }

  return {
    ...value,
    adaptiveCapacity: { ...value.adaptiveCapacity },
    projectAdmissions: value.projectAdmissions.map((entry) => ({ ...entry })),
    generationControlHeads: normalizedGenerationControlHeads,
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
  adaptiveCapacity: {
    cooldownUntil: null,
    feedbackEpoch: 0,
    successStreak: 0
  },
  sequence: 0,
  projectAdmissions: [],
  generationControlHeads: [],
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

const generationControlHead = (state, projectId) => state.generationControlHeads
  .find((entry) => entry.projectId === projectId) ?? null;

const supersedeGenerationControlHead = (state, projectId, now) => {
  const current = generationControlHead(state, projectId);
  if (current === null || current.supersededAt !== null) return false;
  const supersededAt = currentTimestamp(now);
  const index = state.generationControlHeads.findIndex(
    (entry) => entry.projectId === projectId
  );
  state.generationControlHeads[index] = {
    ...current,
    admissionState: 'open',
    supersededAt,
    updatedAt: supersededAt
  };
  return true;
};

const generationControlAllowsAdmission = (fence, admissionState) => (
  (fence.desiredState === 'running' && admissionState === 'open')
  || (fence.desiredState === 'paused' && admissionState === 'paused')
  || (fence.desiredState === 'cancelled'
    && ['cancelling', 'cancelled'].includes(admissionState))
);

const applyGenerationControlFence = ({ state, projectId, admissionState, fence, now }) => {
  if (!generationControlAllowsAdmission(fence, admissionState)) {
    throw new TypeError('generation control fence does not authorize the requested admission');
  }
  const currentAdmissionState = projectAdmission(state, projectId);
  const current = generationControlHead(state, projectId);
  if (currentAdmissionState === 'project_integrity_blocked') {
    fail(
      'PROJECT_INTEGRITY_BLOCKED',
      'project integrity admission cannot be changed by generation control',
      { projectId, currentAdmissionState, currentGenerationControlHead: current }
    );
  }
  if (current && current.supersededAt !== null && fence.revision <= current.revision) {
    fail(
      'GENERATION_CONTROL_FENCE_STALE',
      'generation control revision was permanently superseded by a later reopen',
      { projectId, currentAdmissionState, currentGenerationControlHead: current }
    );
  }
  if (current && fence.revision < current.revision) {
    fail(
      'GENERATION_CONTROL_FENCE_STALE',
      'generation control revision was superseded by a newer persisted intent',
      { projectId, currentAdmissionState, currentGenerationControlHead: current }
    );
  }
  if (current && fence.revision === current.revision) {
    if (fence.runId !== current.runId || fence.desiredState !== current.desiredState) {
      fail(
        'GENERATION_CONTROL_FENCE_CONFLICT',
        'generation control revision is bound to another run or desired state',
        { projectId, currentAdmissionState, currentGenerationControlHead: current }
      );
    }
    if (admissionState === current.admissionState) {
      return { changed: false, authoritativeAdmissionState: null };
    }
    const cancellationProgresses = fence.desiredState === 'cancelled'
      && current.admissionState === 'cancelling'
      && admissionState === 'cancelled';
    const cancellationAlreadyCompleted = fence.desiredState === 'cancelled'
      && current.admissionState === 'cancelled'
      && admissionState === 'cancelling';
    if (cancellationAlreadyCompleted) {
      return { changed: false, authoritativeAdmissionState: 'cancelled' };
    }
    if (!cancellationProgresses) {
      fail(
        'GENERATION_CONTROL_FENCE_STALE',
        'generation control admission cannot regress within the same persisted revision',
        { projectId, currentAdmissionState, currentGenerationControlHead: current }
      );
    }
  }
  const next = {
    projectId,
    runId: fence.runId,
    revision: fence.revision,
    desiredState: fence.desiredState,
    admissionState,
    supersededAt: null,
    updatedAt: currentTimestamp(now)
  };
  const index = state.generationControlHeads.findIndex(
    (entry) => entry.projectId === projectId
  );
  if (index >= 0) state.generationControlHeads[index] = next;
  else state.generationControlHeads.push(next);
  return { changed: true, authoritativeAdmissionState: null };
};

const activeCounts = (state) => {
  const lanes = new Map(IMAGEGEN_GLOBAL_LANES.map((lane) => [lane, 0]));
  for (const reservation of state.reservations) {
    lanes.set(reservation.identity.lane, lanes.get(reservation.identity.lane) + 1);
  }
  return { total: state.reservations.length, lanes };
};

const adaptiveCapacitySnapshot = (state) => ({
  effectiveTotalCapacity: state.effectiveTotalCapacity,
  cooldownUntil: state.adaptiveCapacity.cooldownUntil,
  feedbackEpoch: state.adaptiveCapacity.feedbackEpoch,
  successStreak: state.adaptiveCapacity.successStreak
});

const applyTerminalFeedback = ({ state, reservation, outcome, settledAt }) => {
  const previous = adaptiveCapacitySnapshot(state);
  let status = 'neutral_ignored';
  if (outcome === 'provider_rate_limit') {
    const proposedCooldown = new Date(
      Date.parse(settledAt) + IMAGEGEN_AIMD_COOLDOWN_MS
    ).toISOString();
    state.effectiveTotalCapacity = Math.max(
      IMAGEGEN_MIN_TOTAL_CAPACITY,
      Math.floor(state.effectiveTotalCapacity / 2)
    );
    state.adaptiveCapacity.successStreak = 0;
    state.adaptiveCapacity.cooldownUntil = state.adaptiveCapacity.cooldownUntil === null
      || Date.parse(proposedCooldown) > Date.parse(state.adaptiveCapacity.cooldownUntil)
      ? proposedCooldown
      : state.adaptiveCapacity.cooldownUntil;
    nextFeedbackEpoch(state);
    status = 'capacity_reduced';
  } else if (outcome === 'provider_success') {
    if (state.pendingRuntimeGeneration !== null) {
      status = 'runtime_switch_ignored';
    } else if (reservation.feedbackEpoch !== state.adaptiveCapacity.feedbackEpoch) {
      status = 'stale_epoch_ignored';
    } else if (state.adaptiveCapacity.cooldownUntil !== null
      && Date.parse(settledAt) < Date.parse(state.adaptiveCapacity.cooldownUntil)) {
      status = 'cooldown_ignored';
    } else {
      state.adaptiveCapacity.cooldownUntil = null;
      if (state.effectiveTotalCapacity >= IMAGEGEN_MAX_TOTAL_CAPACITY) {
        state.adaptiveCapacity.successStreak = 0;
        status = 'maximum_capacity';
      } else {
        state.adaptiveCapacity.successStreak += 1;
        if (state.adaptiveCapacity.successStreak >= IMAGEGEN_AIMD_SUCCESS_THRESHOLD) {
          state.effectiveTotalCapacity = Math.min(
            IMAGEGEN_MAX_TOTAL_CAPACITY,
            state.effectiveTotalCapacity + 1
          );
          state.adaptiveCapacity.successStreak = 0;
          status = 'capacity_increased';
        } else {
          status = 'success_recorded';
        }
      }
    }
  } else {
    state.adaptiveCapacity.successStreak = 0;
    status = 'success_streak_reset';
  }
  return {
    status,
    outcome,
    reservationFeedbackEpoch: reservation.feedbackEpoch,
    previous,
    current: adaptiveCapacitySnapshot(state)
  };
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
      feedbackEpoch: state.adaptiveCapacity.feedbackEpoch,
      publicationPermit: null,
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
  initialEffectiveTotalCapacity = IMAGEGEN_INITIAL_TOTAL_CAPACITY,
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
      const raw = JSON.parse(text);
      const parsed = parseState(text, accountIdentityHash);
      if ([
        LEGACY_STATE_VERSION,
        PRE_PUBLICATION_PERMIT_STATE_VERSION,
        PRE_QUARANTINE_AUTHORITY_STATE_VERSION
      ].includes(raw.version)
        || hasExactKeys(raw, PRE_GENERATION_CONTROL_STATE_KEYS)) {
        await persist(parsed);
      }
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

  const withdrawPendingClaim = (input) => {
    assertExactRecord(input, ['identity', 'operationId'], 'pending claim withdrawal input');
    const operationId = assertIdentifier(input.operationId, 'operationId');
    const identity = normalizeIdentity(input.identity, { invocation: 'unbound' });
    return mutate(async (state) => {
      const existingOperation = state.withdrawalJournal.find(
        (entry) => entry.operationId === operationId
      );
      if (existingOperation) {
        if (existingOperation.kind !== 'pending_claim'
          || existingOperation.identities.length !== 1
          || !sameIdentity(existingOperation.identities[0], identity)) {
          fail('WITHDRAWAL_OPERATION_CONFLICT', 'operationId is bound to another withdrawal');
        }
        return {
          changed: false,
          result: {
            operationId,
            status: 'already_withdrawn',
            removedPendingClaim: existingOperation.identities[0],
            grants: []
          }
        };
      }
      assertRuntimeMatches(state, identity.runtimeGeneration);
      if (state.reservations.some(
        (entry) => admissionIdentityKey(entry.identity) === identityKey(identity)
      )) {
        fail(
          'IMAGEGEN_PENDING_CLAIM_ALREADY_RESERVED',
          'active reservation cannot be withdrawn as a pending claim'
        );
      }
      let queue = null;
      let pendingIndex = -1;
      for (const candidate of state.queues) {
        const index = candidate.pending.findIndex(
          (entry) => sameIdentity(entry.identity, identity)
        );
        if (index >= 0) {
          queue = candidate;
          pendingIndex = index;
          break;
        }
      }
      if (queue === null) {
        const fenceKey = claimFenceKey(identity);
        if (state.withdrawalJournal.some(
          (entry) => entry.identities.some(
            (candidate) => claimFenceKey(candidate) === fenceKey
          )
        )) {
          fail('CLAIM_RESERVATION_WITHDRAWN', 'pending claim was withdrawn by another operation');
        }
        if ([
          ...state.abortedReservations,
          ...state.turnClosedReservations,
          ...state.releasedReservations
        ].some((entry) => claimFenceKey(entry.identity) === fenceKey)) {
          fail('CLAIM_RESERVATION_RETIRED', 'terminal claim cannot be withdrawn as pending');
        }
        const conflict = state.queues.flatMap((entry) => entry.pending).find(
          (entry) => queueItemKey(entry.identity) === queueItemKey(identity)
        );
        if (conflict) {
          fail(
            'IMAGEGEN_PENDING_CLAIM_IDENTITY_MISMATCH',
            'pending queue item belongs to another exact claim identity'
          );
        }
        fail('IMAGEGEN_PENDING_CLAIM_NOT_FOUND', 'pending claim identity is unknown');
      }
      const [removed] = queue.pending.splice(pendingIndex, 1);
      state.withdrawalJournal.push({
        operationId,
        kind: 'pending_claim',
        projectId: identity.projectId,
        runtimeGeneration: identity.runtimeGeneration,
        previousState: 'pending',
        nextState: 'withdrawn',
        createdAt: currentTimestamp(now),
        acknowledgedAt: null,
        identities: [identity]
      });
      cleanupQueues(state);
      const dispatched = dispatchWithoutConsumingCloseHeadroom(
        state,
        { now, createReservationToken }
      );
      return {
        changed: true,
        result: {
          operationId,
          status: 'withdrawn',
          removedPendingClaim: removed.identity,
          grants: dispatched.result.grants,
          dispatchStatus: dispatched.result.status ?? 'runtime_switch_pending',
          dispatchErrorCode: dispatched.result.errorCode ?? null
        }
      };
    });
  };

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
        resetFeedbackWindow(state);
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
        resetFeedbackWindow(state);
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

  const settleActiveReservationState = ({
    state,
    activeIndex,
    reservationToken,
    identity,
    outcome,
    quarantineAuthoritySha256 = null
  }) => {
      const reservation = state.reservations[activeIndex];
      const releasedAt = currentTimestamp(now);
      const feedback = outcome === null ? null : applyTerminalFeedback({
        state,
        reservation,
        outcome,
        settledAt: releasedAt
      });
      state.reservations.splice(activeIndex, 1);
      state.releasedReservations.push({
        reservationToken,
        identity,
        feedbackEpoch: reservation.feedbackEpoch,
        outcome,
        publicationAcknowledgedAt: null,
        publicationPermit: reservation.publicationPermit,
        quarantineAuthoritySha256,
        releasedAt
      });
      cleanupQueues(state);
      let runtimeSwitch = null;
      if (state.pendingRuntimeGeneration !== null && state.reservations.length === 0) {
        const previousRuntimeGeneration = state.runtimeGeneration;
        state.runtimeGeneration = state.pendingRuntimeGeneration;
        state.pendingRuntimeGeneration = null;
        resetFeedbackWindow(state);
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
          status: outcome === null ? 'released' : 'settled',
          ...(outcome === null ? {} : { outcome, feedback }),
          grants: dispatched.result.grants,
          dispatchStatus: dispatched.result.status ?? 'runtime_switch_pending',
          dispatchErrorCode: dispatched.result.errorCode ?? null,
          runtimeSwitch
        }
      };
  };

  const settleImageBoundReservation = ({ reservationToken, identity, outcome = null }) => mutate(
    async (state) => {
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
        if (outcome !== null && released.outcome === null) {
          fail(
            'IMAGEGEN_RESERVATION_OUTCOME_MISSING',
            'legacy release cannot be replayed as trusted terminal feedback'
          );
        }
        if (outcome !== null && released.outcome !== outcome) {
          fail(
            'IMAGEGEN_RESERVATION_OUTCOME_CONFLICT',
            'reservation terminal outcome cannot be replaced'
          );
        }
        return {
          changed: false,
          result: {
            status: outcome === null ? 'already_released' : 'already_settled',
            ...(outcome === null ? {} : {
              outcome,
              feedback: {
                status: 'already_recorded',
                current: adaptiveCapacitySnapshot(state)
              }
            }),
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
      if (reservation.publicationPermit !== null) {
        fail(
          'IMAGEGEN_RESERVATION_PUBLICATION_IN_PROGRESS',
          'a prepared publication permit must be finalized before reservation settlement'
        );
      }
      return settleActiveReservationState({
        state,
        activeIndex,
        reservationToken,
        identity,
        outcome
      });
    }
  );

  const release = (input) => {
    assertExactRecord(input, ['identity', 'reservationToken'], 'release input');
    return settleImageBoundReservation({
      reservationToken: normalizeReservationToken(input.reservationToken),
      identity: normalizeIdentity(input.identity, { invocation: 'bound' })
    });
  };

  /**
   * Atomically records a coordinator-classified terminal provider outcome,
   * releases its exact image-bound reservation, updates account AIMD state,
   * and returns every fair replacement grant produced by the same mutation.
   */
  const settleReservation = (input) => {
    assertExactRecord(input, ['identity', 'outcome', 'reservationToken'], 'settlement input');
    return settleImageBoundReservation({
      reservationToken: normalizeReservationToken(input.reservationToken),
      identity: normalizeIdentity(input.identity, { invocation: 'bound' }),
      outcome: normalizeTerminalOutcome(input.outcome)
    });
  };

  const normalizeSha256 = (value, label) => {
    if (typeof value !== 'string' || !PNG_SHA256.test(value)) {
      throw new TypeError(`${label} must be a lowercase SHA-256 hex digest`);
    }
    return value;
  };

  const normalizeNullableSha256 = (value, label) => value === null
    ? null
    : normalizeSha256(value, label);

  /**
   * Releases capacity for an image whose exact result is retained in quarantine.
   * The authority digest is intentionally separate from a publication permit: a
   * normal recovery can never revive it without the explicit verified-recheck API.
   */
  const settleQuarantinedReservation = (input) => {
    assertExactRecord(
      input,
      ['identity', 'quarantineAuthoritySha256', 'reservationToken'],
      'quarantined reservation settlement input'
    );
    const reservationToken = normalizeReservationToken(input.reservationToken);
    const identity = normalizeIdentity(input.identity, { invocation: 'bound' });
    const quarantineAuthoritySha256 = normalizeSha256(
      input.quarantineAuthoritySha256,
      'quarantineAuthoritySha256'
    );
    return mutate(async (state) => {
      const activeIndex = state.reservations.findIndex(
        (entry) => entry.reservationToken === reservationToken
      );
      if (activeIndex < 0) {
        const released = state.releasedReservations.find(
          (entry) => entry.reservationToken === reservationToken
        ) ?? null;
        if (released === null) {
          fail('IMAGEGEN_RESERVATION_NOT_FOUND', 'quarantined reservation token is unknown');
        }
        if (!sameIdentity(released.identity, identity)) {
          fail(
            'IMAGEGEN_RESERVATION_IDENTITY_MISMATCH',
            'quarantined reservation identity does not match'
          );
        }
        if (released.outcome !== 'project_failure'
          || released.quarantineAuthoritySha256 !== quarantineAuthoritySha256) {
          fail(
            'IMAGEGEN_RESERVATION_QUARANTINE_AUTHORITY_CONFLICT',
            'released reservation is not bound to the exact quarantine authority'
          );
        }
        return {
          changed: false,
          result: {
            status: 'already_quarantined',
            outcome: released.outcome,
            grants: [],
            runtimeSwitch: state.pendingRuntimeGeneration === null
              ? null
              : { status: 'waiting', nextRuntimeGeneration: state.pendingRuntimeGeneration }
          }
        };
      }
      const reservation = state.reservations[activeIndex];
      if (!sameIdentity(reservation.identity, identity)) {
        fail(
          'IMAGEGEN_RESERVATION_IDENTITY_MISMATCH',
          'active quarantined reservation identity does not match'
        );
      }
      if (reservation.publicationPermit !== null) {
        fail(
          'IMAGEGEN_RESERVATION_PUBLICATION_IN_PROGRESS',
          'a prepared publication permit cannot be replaced by quarantine settlement'
        );
      }
      return settleActiveReservationState({
        state,
        activeIndex,
        reservationToken,
        identity,
        outcome: 'project_failure',
        quarantineAuthoritySha256
      });
    });
  };

  const publicationPermitId = ({
    accountIdentityHash,
    reservationToken,
    identity,
    pngSha256,
    receiptSha256
  }) => (
    `publication:${createHash('sha256').update(JSON.stringify([
      accountIdentityHash,
      reservationToken,
      ...IDENTITY_KEYS.map((key) => identity[key]),
      pngSha256,
      receiptSha256
    ])).digest('hex')}`
  );

  const quarantinedPublicationPermitId = ({
    accountIdentityHash,
    reservationToken,
    identity,
    pngSha256,
    receiptSha256,
    quarantineAuthoritySha256
  }) => (
    `quarantine-publication:${createHash('sha256').update(JSON.stringify([
      accountIdentityHash,
      reservationToken,
      ...IDENTITY_KEYS.map((key) => identity[key]),
      pngSha256,
      receiptSha256,
      quarantineAuthoritySha256
    ])).digest('hex')}`
  );

  const preparePublicationPermit = (input) => {
    assertExactRecord(
      input,
      ['identity', 'pngSha256', 'receiptSha256', 'reservationToken'],
      'publication permit preparation input'
    );
    const reservationToken = normalizeReservationToken(input.reservationToken);
    const identity = normalizeIdentity(input.identity, { invocation: 'bound' });
    if (!PNG_SHA256.test(input.pngSha256) || !PNG_SHA256.test(input.receiptSha256)) {
      throw new TypeError('publication permit PNG or receipt SHA-256 is invalid');
    }
    return mutate(async (state) => {
      const permitId = publicationPermitId({
        accountIdentityHash: state.accountIdentityHash,
        reservationToken,
        identity,
        pngSha256: input.pngSha256,
        receiptSha256: input.receiptSha256
      });
      const activeIndex = state.reservations.findIndex(
        (entry) => entry.reservationToken === reservationToken
      );
      if (activeIndex < 0) {
        const released = state.releasedReservations.find(
          (entry) => entry.reservationToken === reservationToken
        ) ?? null;
        if (released !== null && !sameIdentity(released.identity, identity)) {
          fail(
            'IMAGEGEN_RESERVATION_IDENTITY_MISMATCH',
            'released publication reservation identity does not match'
          );
        }
        if (released?.quarantineAuthoritySha256 !== null
          && released?.quarantineAuthoritySha256 !== undefined) {
          fail(
            'IMAGEGEN_RESERVATION_PUBLICATION_AUTHORITY_RETIRED',
            'quarantined publication authority requires an explicit verified recheck'
          );
        }
        if (released !== null
          && released.outcome === 'provider_success'
          && released.publicationPermit?.permitId === permitId
          && released.publicationPermit.pngSha256 === input.pngSha256
          && released.publicationPermit.receiptSha256 === input.receiptSha256
          && released.publicationPermit.quarantineAuthoritySha256 === null) {
          if (released.publicationAcknowledgedAt !== null) {
            fail(
              'IMAGEGEN_RESERVATION_PUBLICATION_ACKNOWLEDGED',
              'acknowledged publication no longer carries recovery authority'
            );
          }
          return {
            changed: false,
            result: {
              status: 'already_committed',
              permit: released.publicationPermit
            }
          };
        }
        if (released !== null && released.publicationPermit !== null) {
          fail(
            'IMAGEGEN_RESERVATION_PUBLICATION_PERMIT_CONFLICT',
            'released reservation cannot replay a different publication identity or permit'
          );
        }
        fail(
          'IMAGEGEN_RESERVATION_PUBLICATION_AUTHORITY_RETIRED',
          'reservation was released, settled, aborted, or retired before publication preparation'
        );
      }
      const reservation = state.reservations[activeIndex];
      if (!sameIdentity(reservation.identity, identity)) {
        fail(
          'IMAGEGEN_RESERVATION_IDENTITY_MISMATCH',
          'active publication reservation identity does not match'
        );
      }
      const admission = projectAdmission(state, identity.projectId);
      if (state.pendingRuntimeGeneration !== null
        || ['cancelled', 'project_integrity_blocked'].includes(admission)) {
        fail(
          'IMAGEGEN_RESERVATION_PUBLICATION_NOT_ADMITTED',
          'publication permit cannot be prepared after cancellation completes, integrity block, or runtime drain'
        );
      }
      if (reservation.publicationPermit !== null) {
        if (reservation.publicationPermit.permitId !== permitId
          || reservation.publicationPermit.pngSha256 !== input.pngSha256
          || reservation.publicationPermit.receiptSha256 !== input.receiptSha256) {
          fail(
            'IMAGEGEN_RESERVATION_PUBLICATION_PERMIT_CONFLICT',
            'reservation already carries a different durable publication permit'
          );
        }
        return {
          changed: false,
          result: {
            status: 'already_prepared',
            permit: reservation.publicationPermit
          }
        };
      }
      reservation.publicationPermit = {
        state: 'publication_prepared',
        permitId,
        pngSha256: input.pngSha256,
        receiptSha256: input.receiptSha256,
        quarantineAuthoritySha256: null,
        preparedAt: currentTimestamp(now)
      };
      return {
        changed: true,
        result: { status: 'prepared', permit: reservation.publicationPermit }
      };
    });
  };

  const finalizePublicationPermit = (input, { requiredOutcome, label }) => {
    assertExactRecord(
      input,
      ['identity', 'outcome', 'permitId', 'reservationToken'],
      `${label} input`
    );
    const reservationToken = normalizeReservationToken(input.reservationToken);
    const identity = normalizeIdentity(input.identity, { invocation: 'bound' });
    const outcome = normalizeTerminalOutcome(input.outcome);
    if (outcome !== requiredOutcome || !RESERVATION_TOKEN.test(input.permitId)) {
      throw new TypeError(`${label} outcome or permitId is invalid`);
    }
    return mutate(async (state) => {
      const activeIndex = state.reservations.findIndex(
        (entry) => entry.reservationToken === reservationToken
      );
      if (activeIndex < 0) {
        const released = state.releasedReservations.find(
          (entry) => entry.reservationToken === reservationToken
        ) ?? null;
        if (released !== null
          && sameIdentity(released.identity, identity)
          && released.publicationPermit?.permitId === input.permitId
          && released.publicationPermit.quarantineAuthoritySha256 === null
          && released.outcome === outcome) {
          return {
            changed: false,
            result: {
              status: outcome === 'provider_success' ? 'already_committed' : 'already_failed',
              outcome,
              grants: [],
              runtimeSwitch: null
            }
          };
        }
        fail(
          'IMAGEGEN_RESERVATION_PUBLICATION_AUTHORITY_RETIRED',
          'publication permit reservation was already retired'
        );
      }
      const reservation = state.reservations[activeIndex];
      if (!sameIdentity(reservation.identity, identity)) {
        fail(
          'IMAGEGEN_RESERVATION_IDENTITY_MISMATCH',
          'publication permit identity does not match the active reservation'
        );
      }
      if (reservation.publicationPermit === null
        || reservation.publicationPermit.permitId !== input.permitId) {
        fail(
          'IMAGEGEN_RESERVATION_PUBLICATION_PERMIT_MISMATCH',
          'publication permit is missing or no longer authoritative'
        );
      }
      return settleActiveReservationState({
        state,
        activeIndex,
        reservationToken,
        identity,
        outcome
      });
    });
  };

  const commitPublicationPermit = (input) => finalizePublicationPermit(input, {
    requiredOutcome: 'provider_success',
    label: 'publication permit commit'
  });

  const failPublicationPermit = (input) => finalizePublicationPermit(input, {
    requiredOutcome: 'project_failure',
    label: 'publication permit failure settlement'
  });

  /**
   * Atomically turns a normal prepared permit into quarantined released history.
   * The released-history branch also repairs the single legacy crash window where
   * failPublicationPermit persisted project_failure before the durable gate owner
   * could attach its exact quarantine fingerprint.
   */
  const failQuarantinedPublicationPermit = (input) => {
    assertExactRecord(input, [
      'identity',
      'permitId',
      'pngSha256',
      'quarantineAuthoritySha256',
      'receiptSha256',
      'reservationToken'
    ], 'quarantined publication permit failure input');
    const reservationToken = normalizeReservationToken(input.reservationToken);
    const identity = normalizeIdentity(input.identity, { invocation: 'bound' });
    const pngSha256 = normalizeSha256(input.pngSha256, 'pngSha256');
    const receiptSha256 = normalizeSha256(input.receiptSha256, 'receiptSha256');
    const quarantineAuthoritySha256 = normalizeSha256(
      input.quarantineAuthoritySha256,
      'quarantineAuthoritySha256'
    );
    if (!RESERVATION_TOKEN.test(input.permitId)) {
      throw new TypeError('quarantined publication failure permitId is invalid');
    }
    return mutate(async (state) => {
      const expectedOrdinaryPermitId = publicationPermitId({
        accountIdentityHash: state.accountIdentityHash,
        reservationToken,
        identity,
        pngSha256,
        receiptSha256
      });
      if (input.permitId !== expectedOrdinaryPermitId) {
        fail(
          'IMAGEGEN_RESERVATION_PUBLICATION_PERMIT_MISMATCH',
          'quarantine failure does not match the exact normal publication permit'
        );
      }
      const activeIndex = state.reservations.findIndex(
        (entry) => entry.reservationToken === reservationToken
      );
      if (activeIndex >= 0) {
        const reservation = state.reservations[activeIndex];
        if (!sameIdentity(reservation.identity, identity)) {
          fail(
            'IMAGEGEN_RESERVATION_IDENTITY_MISMATCH',
            'quarantined publication failure identity does not match'
          );
        }
        if (reservation.publicationPermit?.permitId !== expectedOrdinaryPermitId
          || reservation.publicationPermit.pngSha256 !== pngSha256
          || reservation.publicationPermit.receiptSha256 !== receiptSha256
          || reservation.publicationPermit.quarantineAuthoritySha256 !== null) {
          fail(
            'IMAGEGEN_RESERVATION_PUBLICATION_PERMIT_MISMATCH',
            'active quarantine failure no longer owns the exact normal permit'
          );
        }
        return settleActiveReservationState({
          state,
          activeIndex,
          reservationToken,
          identity,
          outcome: 'project_failure',
          quarantineAuthoritySha256
        });
      }

      const released = state.releasedReservations.find(
        (entry) => entry.reservationToken === reservationToken
      ) ?? null;
      if (released === null) {
        fail(
          'IMAGEGEN_RESERVATION_PUBLICATION_AUTHORITY_RETIRED',
          'quarantined publication failure reservation is unavailable'
        );
      }
      if (!sameIdentity(released.identity, identity)) {
        fail(
          'IMAGEGEN_RESERVATION_IDENTITY_MISMATCH',
          'released quarantine failure identity does not match'
        );
      }
      if (released.outcome !== 'project_failure'
        || released.publicationAcknowledgedAt !== null) {
        fail(
          'IMAGEGEN_RESERVATION_PUBLICATION_AUTHORITY_RETIRED',
          'released reservation is not an unacknowledged project failure'
        );
      }
      const expectedQuarantinePermitId = quarantinedPublicationPermitId({
        accountIdentityHash: state.accountIdentityHash,
        reservationToken,
        identity,
        pngSha256,
        receiptSha256,
        quarantineAuthoritySha256
      });
      const exactOrdinaryPermit = released.publicationPermit?.permitId
          === expectedOrdinaryPermitId
        && released.publicationPermit.pngSha256 === pngSha256
        && released.publicationPermit.receiptSha256 === receiptSha256
        && released.publicationPermit.quarantineAuthoritySha256 === null;
      const exactQuarantinePermit = released.publicationPermit?.permitId
          === expectedQuarantinePermitId
        && released.publicationPermit.pngSha256 === pngSha256
        && released.publicationPermit.receiptSha256 === receiptSha256
        && released.publicationPermit.quarantineAuthoritySha256
          === quarantineAuthoritySha256;
      if (!exactOrdinaryPermit && !exactQuarantinePermit) {
        fail(
          'IMAGEGEN_RESERVATION_PUBLICATION_PERMIT_MISMATCH',
          'released quarantine failure does not match its exact publication permit'
        );
      }
      if (released.quarantineAuthoritySha256 !== null
        && released.quarantineAuthoritySha256 !== quarantineAuthoritySha256) {
        fail(
          'IMAGEGEN_RESERVATION_QUARANTINE_AUTHORITY_CONFLICT',
          'released publication failure carries another quarantine authority'
        );
      }
      if (released.quarantineAuthoritySha256 === quarantineAuthoritySha256) {
        return {
          changed: false,
          result: {
            status: 'already_quarantined',
            outcome: 'project_failure',
            grants: [],
            runtimeSwitch: null
          }
        };
      }
      released.quarantineAuthoritySha256 = quarantineAuthoritySha256;
      return {
        changed: true,
        result: {
          status: 'quarantine_backfilled',
          outcome: 'project_failure',
          grants: [],
          runtimeSwitch: null
        }
      };
    });
  };

  const prepareQuarantinedPublicationPermit = (input) => {
    assertExactRecord(input, [
      'identity',
      'pngSha256',
      'quarantineAuthoritySha256',
      'receiptSha256',
      'reservationToken'
    ], 'quarantined publication permit preparation input');
    const reservationToken = normalizeReservationToken(input.reservationToken);
    const identity = normalizeIdentity(input.identity, { invocation: 'bound' });
    const pngSha256 = normalizeSha256(input.pngSha256, 'pngSha256');
    const receiptSha256 = normalizeSha256(input.receiptSha256, 'receiptSha256');
    const quarantineAuthoritySha256 = normalizeSha256(
      input.quarantineAuthoritySha256,
      'quarantineAuthoritySha256'
    );
    return mutate(async (state) => {
      const released = state.releasedReservations.find(
        (entry) => entry.reservationToken === reservationToken
      ) ?? null;
      if (released === null) {
        fail(
          'IMAGEGEN_RESERVATION_PUBLICATION_AUTHORITY_RETIRED',
          'quarantined publication reservation is not released history'
        );
      }
      if (!sameIdentity(released.identity, identity)) {
        fail(
          'IMAGEGEN_RESERVATION_IDENTITY_MISMATCH',
          'quarantined publication identity does not match released history'
        );
      }
      const permitId = quarantinedPublicationPermitId({
        accountIdentityHash: state.accountIdentityHash,
        reservationToken,
        identity,
        pngSha256,
        receiptSha256,
        quarantineAuthoritySha256
      });
      const exactPermit = released.publicationPermit !== null
        && released.publicationPermit.permitId === permitId
        && released.publicationPermit.pngSha256 === pngSha256
        && released.publicationPermit.receiptSha256 === receiptSha256
        && released.publicationPermit.quarantineAuthoritySha256
          === quarantineAuthoritySha256;
      if (released.outcome === 'provider_success'
        && released.quarantineAuthoritySha256 === null
        && exactPermit) {
        if (released.publicationAcknowledgedAt !== null) {
          fail(
            'IMAGEGEN_RESERVATION_PUBLICATION_ACKNOWLEDGED',
            'acknowledged quarantined publication no longer carries recovery authority'
          );
        }
        return {
          changed: false,
          result: { status: 'already_committed', permit: released.publicationPermit }
        };
      }
      if (released.quarantineAuthoritySha256 === null) {
        fail(
          'IMAGEGEN_RESERVATION_PUBLICATION_AUTHORITY_RETIRED',
          'quarantine publication authority was committed, discarded, or retired'
        );
      }
      if (released.outcome !== 'project_failure'
        || released.quarantineAuthoritySha256 !== quarantineAuthoritySha256) {
        fail(
          'IMAGEGEN_RESERVATION_QUARANTINE_AUTHORITY_CONFLICT',
          'released reservation carries a different quarantine authority'
        );
      }
      if (released.publicationPermit !== null) {
        const ordinaryPermitId = publicationPermitId({
          accountIdentityHash: state.accountIdentityHash,
          reservationToken,
          identity,
          pngSha256,
          receiptSha256
        });
        const exactOrdinaryFailurePrecursor =
          released.publicationPermit.permitId === ordinaryPermitId
          && released.publicationPermit.pngSha256 === pngSha256
          && released.publicationPermit.receiptSha256 === receiptSha256
          && released.publicationPermit.quarantineAuthoritySha256 === null;
        if (exactOrdinaryFailurePrecursor) {
          released.publicationPermit = {
            state: 'publication_prepared',
            permitId,
            pngSha256,
            receiptSha256,
            quarantineAuthoritySha256,
            preparedAt: currentTimestamp(now)
          };
          return {
            changed: true,
            result: { status: 'prepared', permit: released.publicationPermit }
          };
        }
        if (!exactPermit) {
          fail(
            'IMAGEGEN_RESERVATION_PUBLICATION_PERMIT_CONFLICT',
            'quarantined reservation already carries a different publication permit'
          );
        }
        return {
          changed: false,
          result: { status: 'already_prepared', permit: released.publicationPermit }
        };
      }
      released.publicationPermit = {
        state: 'publication_prepared',
        permitId,
        pngSha256,
        receiptSha256,
        quarantineAuthoritySha256,
        preparedAt: currentTimestamp(now)
      };
      return {
        changed: true,
        result: { status: 'prepared', permit: released.publicationPermit }
      };
    });
  };

  const commitQuarantinedPublicationPermit = (input) => {
    assertExactRecord(input, [
      'identity',
      'permitId',
      'pngSha256',
      'quarantineAuthoritySha256',
      'receiptSha256',
      'reservationToken'
    ], 'quarantined publication permit commit input');
    const reservationToken = normalizeReservationToken(input.reservationToken);
    const identity = normalizeIdentity(input.identity, { invocation: 'bound' });
    const pngSha256 = normalizeSha256(input.pngSha256, 'pngSha256');
    const receiptSha256 = normalizeSha256(input.receiptSha256, 'receiptSha256');
    const quarantineAuthoritySha256 = normalizeSha256(
      input.quarantineAuthoritySha256,
      'quarantineAuthoritySha256'
    );
    if (!RESERVATION_TOKEN.test(input.permitId)) {
      throw new TypeError('quarantined publication permitId is invalid');
    }
    return mutate(async (state) => {
      const released = state.releasedReservations.find(
        (entry) => entry.reservationToken === reservationToken
      ) ?? null;
      if (released === null) {
        fail(
          'IMAGEGEN_RESERVATION_PUBLICATION_AUTHORITY_RETIRED',
          'quarantined publication reservation is unavailable'
        );
      }
      if (!sameIdentity(released.identity, identity)) {
        fail(
          'IMAGEGEN_RESERVATION_IDENTITY_MISMATCH',
          'quarantined publication commit identity does not match'
        );
      }
      const expectedPermitId = quarantinedPublicationPermitId({
        accountIdentityHash: state.accountIdentityHash,
        reservationToken,
        identity,
        pngSha256,
        receiptSha256,
        quarantineAuthoritySha256
      });
      if (input.permitId !== expectedPermitId
        || released.publicationPermit?.permitId !== expectedPermitId
        || released.publicationPermit.pngSha256 !== pngSha256
        || released.publicationPermit.receiptSha256 !== receiptSha256
        || released.publicationPermit.quarantineAuthoritySha256
          !== quarantineAuthoritySha256) {
        fail(
          'IMAGEGEN_RESERVATION_PUBLICATION_PERMIT_MISMATCH',
          'quarantined publication permit is missing or does not match exact evidence'
        );
      }
      if (released.outcome === 'provider_success'
        && released.quarantineAuthoritySha256 === null) {
        return {
          changed: false,
          result: {
            status: 'already_committed',
            outcome: 'provider_success',
            grants: [],
            runtimeSwitch: null
          }
        };
      }
      if (released.outcome !== 'project_failure'
        || released.quarantineAuthoritySha256 !== quarantineAuthoritySha256) {
        fail(
          'IMAGEGEN_RESERVATION_QUARANTINE_AUTHORITY_CONFLICT',
          'quarantined publication commit crossed its durable authority'
        );
      }
      released.outcome = 'provider_success';
      released.quarantineAuthoritySha256 = null;
      return {
        changed: true,
        result: {
          status: 'committed',
          outcome: 'provider_success',
          grants: [],
          runtimeSwitch: null
        }
      };
    });
  };

  const replaceQuarantinedPublicationAuthority = createQuarantineAuthorityReplacement({
    assertExactRecord,
    normalizeReservationToken,
    normalizeIdentity,
    normalizeSha256,
    validPermitId: (value) => RESERVATION_TOKEN.test(value),
    mutate,
    fail,
    sameIdentity,
    quarantinedPublicationPermitId
  });

  const retireQuarantinedPublicationAuthority = (input) => {
    assertExactRecord(input, [
      'identity',
      'permitId',
      'pngSha256',
      'quarantineAuthoritySha256',
      'receiptSha256',
      'reservationToken'
    ], 'quarantined publication authority retirement input');
    const reservationToken = normalizeReservationToken(input.reservationToken);
    const identity = normalizeIdentity(input.identity, { invocation: 'bound' });
    const quarantineAuthoritySha256 = normalizeSha256(
      input.quarantineAuthoritySha256,
      'quarantineAuthoritySha256'
    );
    const permitId = input.permitId === null
      ? null
      : normalizeReservationToken(input.permitId);
    const pngSha256 = normalizeNullableSha256(input.pngSha256, 'pngSha256');
    const receiptSha256 = normalizeNullableSha256(input.receiptSha256, 'receiptSha256');
    if ((permitId === null) !== (pngSha256 === null)
      || (permitId === null) !== (receiptSha256 === null)) {
      throw new TypeError('retired quarantine permit identity must be entirely null or exact');
    }
    return mutate(async (state) => {
      const released = state.releasedReservations.find(
        (entry) => entry.reservationToken === reservationToken
      ) ?? null;
      if (released === null) {
        fail(
          'IMAGEGEN_RESERVATION_PUBLICATION_AUTHORITY_RETIRED',
          'quarantined publication reservation is unavailable'
        );
      }
      if (!sameIdentity(released.identity, identity)) {
        fail(
          'IMAGEGEN_RESERVATION_IDENTITY_MISMATCH',
          'quarantine retirement identity does not match released history'
        );
      }
      if (released.outcome !== 'project_failure'
        || released.quarantineAuthoritySha256 !== quarantineAuthoritySha256) {
        fail(
          'IMAGEGEN_RESERVATION_QUARANTINE_AUTHORITY_CONFLICT',
          'quarantine retirement crossed its durable authority'
        );
      }
      if (released.publicationPermit === null) {
        if (permitId !== null) {
          fail(
            'IMAGEGEN_RESERVATION_PUBLICATION_PERMIT_MISMATCH',
            'quarantined reservation has no publication permit to retire'
          );
        }
      } else {
        const expectedQuarantinePermitId = quarantinedPublicationPermitId({
          accountIdentityHash: state.accountIdentityHash,
          reservationToken,
          identity,
          pngSha256,
          receiptSha256,
          quarantineAuthoritySha256
        });
        const expectedOrdinaryPermitId = publicationPermitId({
          accountIdentityHash: state.accountIdentityHash,
          reservationToken,
          identity,
          pngSha256,
          receiptSha256
        });
        const exactQuarantinePermit = permitId === expectedQuarantinePermitId
          && released.publicationPermit.permitId === expectedQuarantinePermitId
          && released.publicationPermit.quarantineAuthoritySha256
            === quarantineAuthoritySha256;
        const exactOrdinaryFailurePrecursor = permitId === expectedOrdinaryPermitId
          && released.publicationPermit.permitId === expectedOrdinaryPermitId
          && released.publicationPermit.quarantineAuthoritySha256 === null;
        if ((!exactQuarantinePermit && !exactOrdinaryFailurePrecursor)
          || released.publicationPermit.pngSha256 !== pngSha256
          || released.publicationPermit.receiptSha256 !== receiptSha256
        ) {
          fail(
            'IMAGEGEN_RESERVATION_PUBLICATION_PERMIT_MISMATCH',
            'quarantine retirement does not match its prepared publication permit'
          );
        }
      }
      released.publicationPermit = null;
      released.quarantineAuthoritySha256 = null;
      return {
        changed: true,
        result: { status: 'retired', grants: [], runtimeSwitch: null }
      };
    });
  };

  const acknowledgePublicationPermit = (input) => {
    assertExactRecord(input, [
      'identity',
      'outcome',
      'permitId',
      'pngSha256',
      'quarantineAuthoritySha256',
      'receiptSha256',
      'reservationToken'
    ], 'publication permit acknowledgement input');
    const reservationToken = normalizeReservationToken(input.reservationToken);
    const identity = normalizeIdentity(input.identity, { invocation: 'bound' });
    const outcome = normalizeTerminalOutcome(input.outcome);
    const pngSha256 = normalizeSha256(input.pngSha256, 'pngSha256');
    const receiptSha256 = normalizeSha256(input.receiptSha256, 'receiptSha256');
    const quarantineAuthoritySha256 = normalizeNullableSha256(
      input.quarantineAuthoritySha256,
      'quarantineAuthoritySha256'
    );
    if (!RESERVATION_TOKEN.test(input.permitId)) {
      throw new TypeError('publication acknowledgement permitId is invalid');
    }
    return mutate(async (state) => {
      const released = state.releasedReservations.find(
        (entry) => entry.reservationToken === reservationToken
      ) ?? null;
      if (released === null) {
        fail(
          'IMAGEGEN_RESERVATION_PUBLICATION_AUTHORITY_RETIRED',
          'publication acknowledgement reservation is unavailable'
        );
      }
      if (!sameIdentity(released.identity, identity)) {
        fail(
          'IMAGEGEN_RESERVATION_IDENTITY_MISMATCH',
          'publication acknowledgement identity does not match'
        );
      }
      if (released.quarantineAuthoritySha256 !== null) {
        fail(
          'IMAGEGEN_RESERVATION_QUARANTINE_AUTHORITY_CONFLICT',
          'unresolved quarantine authority cannot be acknowledged as terminal'
        );
      }
      const expectedPermitId = quarantineAuthoritySha256 === null
        ? publicationPermitId({
          accountIdentityHash: state.accountIdentityHash,
          reservationToken,
          identity,
          pngSha256,
          receiptSha256
        })
        : quarantinedPublicationPermitId({
          accountIdentityHash: state.accountIdentityHash,
          reservationToken,
          identity,
          pngSha256,
          receiptSha256,
          quarantineAuthoritySha256
        });
      if (released.outcome !== outcome
        || input.permitId !== expectedPermitId
        || released.publicationPermit?.permitId !== expectedPermitId
        || released.publicationPermit.pngSha256 !== pngSha256
        || released.publicationPermit.receiptSha256 !== receiptSha256
        || released.publicationPermit.quarantineAuthoritySha256
          !== quarantineAuthoritySha256) {
        fail(
          'IMAGEGEN_RESERVATION_PUBLICATION_PERMIT_MISMATCH',
          'publication acknowledgement does not match exact terminal authority'
        );
      }
      if (released.publicationAcknowledgedAt !== null) {
        return {
          changed: false,
          result: {
            status: 'already_acknowledged',
            acknowledgedAt: released.publicationAcknowledgedAt
          }
        };
      }
      released.publicationAcknowledgedAt = currentTimestamp(now);
      return {
        changed: true,
        result: {
          status: 'acknowledged',
          acknowledgedAt: released.publicationAcknowledgedAt
        }
      };
    });
  };

  const setProjectAdmission = (input) => {
    const hasGenerationControlFence = isRecord(input)
      && Object.hasOwn(input, 'generationControlFence');
    assertExactRecord(
      input,
      hasGenerationControlFence
        ? ['generationControlFence', 'operationId', 'projectId', 'runtimeGeneration', 'state']
        : ['operationId', 'projectId', 'runtimeGeneration', 'state'],
      'project admission input'
    );
    const operationId = assertIdentifier(input.operationId, 'operationId');
    const projectId = assertIdentifier(input.projectId, 'projectId');
    const runtimeGeneration = assertRuntimeGeneration(input.runtimeGeneration);
    if (!PROJECT_ADMISSION_SET.has(input.state)) {
      throw new TypeError('project admission state is unsupported');
    }
    const controlFence = hasGenerationControlFence
      ? normalizeGenerationControlFence(input.generationControlFence)
      : null;
    return mutate(async (state) => {
      if (['cancelling', 'cancelled'].includes(input.state)
        && state.reservations.some((entry) => (
          entry.identity.projectId === projectId && entry.publicationPermit !== null
        ))) {
        fail(
          'IMAGEGEN_RESERVATION_PUBLICATION_IN_PROGRESS',
          'project cancellation cannot overtake a prepared publication permit'
        );
      }
      let generationControl = {
        changed: false,
        authoritativeAdmissionState: null
      };
      if (controlFence !== null) {
        assertRuntimeMatches(state, runtimeGeneration);
        generationControl = applyGenerationControlFence({
          state,
          projectId,
          admissionState: input.state,
          fence: controlFence,
          now
        });
        if (generationControl.authoritativeAdmissionState !== null) {
          return {
            changed: false,
            result: {
              operationId,
              status: generationControl.authoritativeAdmissionState,
              previousState: generationControl.authoritativeAdmissionState,
              removedPending: 0,
              removedPendingClaims: [],
              activeReservations: state.reservations.filter(
                (entry) => entry.identity.projectId === projectId
              ).length,
              grants: []
            }
          };
        }
      }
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
      if (controlFence === null) {
        assertRuntimeMatches(state, runtimeGeneration);
        if (input.state === 'open') {
          generationControl.changed = supersedeGenerationControlHead(
            state,
            projectId,
            now
          );
        }
      }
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
      // Paused claims remain durably queued so resume can dispatch the exact
      // same fence. Cancellation and integrity blocking retire pending work.
      if (!['open', 'paused'].includes(input.state)) {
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
        changed: generationControl.changed
          || before !== input.state
          || removedPendingClaims.length > 0
          || dispatched.changed,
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
      if (previous !== capacity) resetFeedbackWindow(state);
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
      if (state.reservations.some((entry) => entry.publicationPermit !== null)) {
        fail(
          'IMAGEGEN_RESERVATION_PUBLICATION_IN_PROGRESS',
          'runtime generation cannot switch while a publication permit is prepared'
        );
      }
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
        resetFeedbackWindow(state);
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

  /**
   * Explicit, bounded maintenance boundary. Detailed terminal identities are
   * removed only when the recovery owner confirms each exact token+identity;
   * withdrawal identities additionally require their durable acknowledgement.
   */
  const compactHistory = (input) => {
    assertExactRecord(input, [
      'acknowledgedWithdrawalOperationIds',
      'confirmedTerminals',
      'retentionCutoff',
      'runtimeGeneration'
    ], 'history compaction input');
    assertRuntimeGeneration(input.runtimeGeneration);
    if (!isTimestamp(input.retentionCutoff)) {
      throw new TypeError('retentionCutoff must be an exact ISO timestamp');
    }
    if (!Array.isArray(input.confirmedTerminals)
      || !Array.isArray(input.acknowledgedWithdrawalOperationIds)
      || input.confirmedTerminals.length + input.acknowledgedWithdrawalOperationIds.length < 1
      || input.confirmedTerminals.length + input.acknowledgedWithdrawalOperationIds.length
        > IMAGEGEN_HISTORY_COMPACTION_LIMIT) {
      throw new TypeError(
        `history compaction must confirm 1..${IMAGEGEN_HISTORY_COMPACTION_LIMIT} entries`
      );
    }
    const confirmedTerminals = input.confirmedTerminals.map((entry) => {
      assertExactRecord(entry, TERMINAL_HISTORY_REFERENCE_KEYS, 'terminal history reference');
      return {
        reservationToken: normalizeReservationToken(entry.reservationToken),
        identity: normalizeIdentity(entry.identity)
      };
    });
    const terminalTokens = new Set(confirmedTerminals.map((entry) => entry.reservationToken));
    if (terminalTokens.size !== confirmedTerminals.length) {
      throw new TypeError('terminal history references cannot duplicate reservationToken');
    }
    const acknowledgedWithdrawalOperationIds = input.acknowledgedWithdrawalOperationIds.map(
      (entry) => assertIdentifier(entry, 'acknowledged withdrawal operationId')
    );
    if (new Set(acknowledgedWithdrawalOperationIds).size
      !== acknowledgedWithdrawalOperationIds.length) {
      throw new TypeError('acknowledged withdrawal operationIds cannot be duplicated');
    }
    const cutoffMilliseconds = Date.parse(input.retentionCutoff);
    return mutate(async (state) => {
      assertRuntimeMatches(state, input.runtimeGeneration);
      if (cutoffMilliseconds > Date.parse(currentTimestamp(now))) {
        fail(
          'IMAGEGEN_HISTORY_RETENTION_CUTOFF_FUTURE',
          'retention cutoff cannot be later than the trusted maintenance clock'
        );
      }
      const terminalByToken = new Map([
        ...state.abortedReservations.map((entry) => [entry.reservationToken, {
          entry,
          kind: 'aborted',
          timestamp: entry.abortedAt
        }]),
        ...state.turnClosedReservations.map((entry) => [entry.reservationToken, {
          entry,
          kind: 'turn_closed',
          timestamp: entry.closedAt
        }]),
        ...state.releasedReservations.map((entry) => [entry.reservationToken, {
          entry,
          kind: 'released',
          timestamp: entry.releasedAt
        }])
      ]);
      const activeOrPendingFences = new Set([
        ...state.reservations.map((entry) => claimFenceKey(entry.identity)),
        ...state.queues.flatMap((entry) => entry.pending.map(
          (pending) => claimFenceKey(pending.identity)
        ))
      ]);
      const unacknowledgedWithdrawalFences = new Set(
        state.withdrawalJournal
          .filter((entry) => entry.acknowledgedAt === null)
          .flatMap((entry) => entry.identities.map((identity) => claimFenceKey(identity)))
      );
      const removed = { aborted: 0, released: 0, turnClosed: 0, withdrawals: 0 };
      for (const reference of confirmedTerminals) {
        if (state.reservations.some(
          (entry) => entry.reservationToken === reference.reservationToken
        )) {
          fail(
            'IMAGEGEN_TERMINAL_HISTORY_STILL_ACTIVE',
            'active reservation cannot be compacted as terminal history'
          );
        }
        const terminal = terminalByToken.get(reference.reservationToken);
        if (!terminal) {
          fail(
            'IMAGEGEN_TERMINAL_HISTORY_NOT_FOUND',
            'confirmed terminal reservation history is unknown'
          );
        }
        if (!sameIdentity(terminal.entry.identity, reference.identity)) {
          fail(
            'IMAGEGEN_RESERVATION_IDENTITY_MISMATCH',
            'terminal history reference does not match its exact identity'
          );
        }
        if (terminal.kind === 'released'
          && terminal.entry.quarantineAuthoritySha256 !== null) {
          fail(
            'IMAGEGEN_TERMINAL_QUARANTINE_UNRESOLVED',
            'unresolved quarantine authority cannot be compacted'
          );
        }
        if (terminal.kind === 'released'
          && terminal.entry.publicationPermit !== null
          && terminal.entry.publicationAcknowledgedAt === null) {
          fail(
            'IMAGEGEN_TERMINAL_PUBLICATION_UNACKNOWLEDGED',
            'publication permit must be acknowledged before terminal compaction'
          );
        }
        if (Date.parse(terminal.timestamp) >= cutoffMilliseconds) {
          fail(
            'IMAGEGEN_HISTORY_RETENTION_NOT_MET',
            'terminal history has not exceeded the explicit retention cutoff'
          );
        }
        const fenceKey = claimFenceKey(reference.identity);
        if (activeOrPendingFences.has(fenceKey)
          || unacknowledgedWithdrawalFences.has(fenceKey)) {
          fail(
            'IMAGEGEN_TERMINAL_HISTORY_REFERENCED',
            'terminal identity still has an active recovery reference'
          );
        }
        if (terminal.kind === 'aborted') removed.aborted += 1;
        else if (terminal.kind === 'turn_closed') removed.turnClosed += 1;
        else removed.released += 1;
      }
      const confirmedWithdrawalIds = new Set(acknowledgedWithdrawalOperationIds);
      for (const operationId of confirmedWithdrawalIds) {
        const operation = state.withdrawalJournal.find(
          (entry) => entry.operationId === operationId
        );
        if (!operation) {
          fail('WITHDRAWAL_OPERATION_NOT_FOUND', 'confirmed withdrawal operation is unknown');
        }
        if (operation.acknowledgedAt === null) {
          fail(
            'WITHDRAWAL_OPERATION_NOT_ACKNOWLEDGED',
            'unacknowledged recovery identity cannot be compacted'
          );
        }
        if (Date.parse(operation.acknowledgedAt) >= cutoffMilliseconds) {
          fail(
            'IMAGEGEN_HISTORY_RETENTION_NOT_MET',
            'withdrawal acknowledgement has not exceeded the explicit retention cutoff'
          );
        }
        if (operation.identities.some((identity) => (
          activeOrPendingFences.has(claimFenceKey(identity))
        ))) {
          fail(
            'IMAGEGEN_TERMINAL_HISTORY_REFERENCED',
            'acknowledged withdrawal identity is still active or pending'
          );
        }
        removed.withdrawals += 1;
      }
      state.abortedReservations = state.abortedReservations.filter(
        (entry) => !terminalTokens.has(entry.reservationToken)
      );
      state.turnClosedReservations = state.turnClosedReservations.filter(
        (entry) => !terminalTokens.has(entry.reservationToken)
      );
      state.releasedReservations = state.releasedReservations.filter(
        (entry) => !terminalTokens.has(entry.reservationToken)
      );
      state.withdrawalJournal = state.withdrawalJournal.filter(
        (entry) => !confirmedWithdrawalIds.has(entry.operationId)
      );
      const dispatched = dispatchWithoutConsumingCloseHeadroom(
        state,
        { now, createReservationToken }
      );
      return {
        changed: true,
        result: {
          status: 'compacted',
          removed,
          grants: dispatched.result.grants,
          dispatchStatus: dispatched.result.status ?? 'runtime_switch_pending',
          dispatchErrorCode: dispatched.result.errorCode ?? null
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
    withdrawPendingClaim,
    dispatch,
    bindTurnIdentity,
    bindImageIdentity,
    bindInvocationIdentity,
    abortUnboundReservation,
    closeTurnWithoutImage,
    release,
    settleReservation,
    settleQuarantinedReservation,
    preparePublicationPermit,
    commitPublicationPermit,
    failPublicationPermit,
    failQuarantinedPublicationPermit,
    prepareQuarantinedPublicationPermit,
    commitQuarantinedPublicationPermit,
    replaceQuarantinedPublicationAuthority,
    retireQuarantinedPublicationAuthority,
    acknowledgePublicationPermit,
    setProjectAdmission,
    setEffectiveTotalCapacity,
    switchRuntimeGeneration,
    acknowledgeWithdrawal,
    compactHistory,
    listPendingWithdrawals,
    inspect,
    get statePath() { return target; }
  });
};
