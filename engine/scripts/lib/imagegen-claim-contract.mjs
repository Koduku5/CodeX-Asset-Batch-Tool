export const CLAIM_FENCE_VERSION = 1;
export const CLAIM_STATE_VERSION = 1;

export const CLAIM_FENCE_FIELDS = Object.freeze([
  'projectId',
  'lane',
  'executionId',
  'slot',
  'claimId',
  'nonce',
  'fenceEpoch',
  'runtimeGeneration'
]);

export const CLAIM_FENCE_LANES = Object.freeze([
  'generation',
  'gallery-revision',
  'gallery-derivation'
]);

export const CLAIM_STABLE_STATES = Object.freeze([
  'claimed',
  'invocation_registered',
  'turn_started',
  'image_started',
  'image_recorded',
  'staged',
  'evidence_verified',
  'publishing',
  'completed'
]);

export const CLAIM_STATE_OVERLAYS = Object.freeze([
  'retry_wait',
  'environment_blocked',
  'integrity_blocked',
  'failed_retryable',
  'retired'
]);

export const CLAIM_STABLE_STATE_RANK = Object.freeze(Object.fromEntries(
  CLAIM_STABLE_STATES.map((state, rank) => [state, rank])
));

const CLAIM_FENCE_FIELD_SET = new Set(CLAIM_FENCE_FIELDS);
const CLAIM_LANE_SET = new Set(CLAIM_FENCE_LANES);
const CLAIM_STABLE_STATE_SET = new Set(CLAIM_STABLE_STATES);
const CLAIM_OVERLAY_SET = new Set(CLAIM_STATE_OVERLAYS);
const CLAIM_STATE_FIELDS = Object.freeze(['version', 'stableState', 'overlay']);
const CLAIM_STATE_FIELD_SET = new Set(CLAIM_STATE_FIELDS);
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;
const RUNTIME_GENERATION_PATTERN = /^[a-f0-9]{32}$/u;
const MAX_IDENTIFIER_LENGTH = 512;

const isRecord = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

const freezeDeep = (value) => {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const entry of Array.isArray(value) ? value : Object.values(value)) freezeDeep(entry);
  return Object.freeze(value);
};

const frozenDetails = (details) => freezeDeep({ ...(isRecord(details) ? details : {}) });

export class ClaimFenceContractError extends Error {
  constructor(code, message, { cause = null, details = {} } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ClaimFenceContractError';
    this.code = code;
    this.details = frozenDetails(details);
  }
}

export class ClaimFenceRetiredError extends ClaimFenceContractError {
  constructor(mismatchedFields) {
    const fields = Object.freeze([...mismatchedFields]);
    super(
      'CLAIM_RETIRED',
      '当前 claim fence 与权威 expected fence 不一致，旧 claim 已失去写入资格',
      { details: { mismatchedFields: fields } }
    );
    this.name = 'ClaimFenceRetiredError';
    this.mismatchedFields = fields;
  }
}

const fail = (code, message, details = {}) => {
  throw new ClaimFenceContractError(code, message, { details });
};

const assertExactKeys = (value, expectedFields, expectedSet, label, code) => {
  if (!isRecord(value)) fail(code, `${label} 必须是 plain object`);
  const ownKeys = Reflect.ownKeys(value);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const unknownFields = ownKeys
    .filter((key) => typeof key !== 'string' || !expectedSet.has(key))
    .map((key) => String(key));
  const missingFields = expectedFields.filter((key) => !Object.hasOwn(descriptors, key));
  const invalidProperties = expectedFields.filter((key) => {
    const descriptor = descriptors[key];
    return descriptor !== undefined
      && (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value'));
  });
  if (unknownFields.length > 0 || missingFields.length > 0
    || invalidProperties.length > 0 || ownKeys.length !== expectedFields.length) {
    fail(code, `${label} 必须只包含固定 data fields`, {
      unknownFields,
      missingFields,
      invalidProperties
    });
  }
};

const normalizeIdentifier = (value, field) => {
  if (typeof value !== 'string' || value.length === 0
    || value.length > MAX_IDENTIFIER_LENGTH || value.trim() !== value
    || CONTROL_CHARACTERS.test(value)) {
    fail(
      'CLAIM_FENCE_INVALID',
      `ClaimFenceV1.${field} 必须是非空、已 trim、无控制字符的字符串`,
      { field }
    );
  }
  return value;
};

export const normalizeClaimFenceV1 = (value) => {
  assertExactKeys(
    value,
    CLAIM_FENCE_FIELDS,
    CLAIM_FENCE_FIELD_SET,
    'ClaimFenceV1',
    'CLAIM_FENCE_INVALID'
  );
  const projectId = normalizeIdentifier(value.projectId, 'projectId');
  const executionId = normalizeIdentifier(value.executionId, 'executionId');
  const claimId = normalizeIdentifier(value.claimId, 'claimId');
  const nonce = normalizeIdentifier(value.nonce, 'nonce');
  if (claimId === nonce) {
    fail(
      'CLAIM_FENCE_INVALID',
      'ClaimFenceV1.claimId 与 nonce 必须是独立身份值',
      { fields: ['claimId', 'nonce'] }
    );
  }
  if (!CLAIM_LANE_SET.has(value.lane)) {
    fail(
      'CLAIM_FENCE_INVALID',
      'ClaimFenceV1.lane 不是 canonical lane',
      { field: 'lane' }
    );
  }
  if (!Number.isSafeInteger(value.slot) || value.slot < 1 || value.slot > 4) {
    fail(
      'CLAIM_FENCE_INVALID',
      'ClaimFenceV1.slot 必须是 1..4 的安全整数',
      { field: 'slot' }
    );
  }
  if (!Number.isSafeInteger(value.fenceEpoch) || value.fenceEpoch < 0) {
    fail(
      'CLAIM_FENCE_INVALID',
      'ClaimFenceV1.fenceEpoch 必须是非负安全整数',
      { field: 'fenceEpoch' }
    );
  }
  if (typeof value.runtimeGeneration !== 'string'
    || !RUNTIME_GENERATION_PATTERN.test(value.runtimeGeneration)) {
    fail(
      'CLAIM_FENCE_INVALID',
      'ClaimFenceV1.runtimeGeneration 必须是 32 位小写 hex',
      { field: 'runtimeGeneration' }
    );
  }
  return freezeDeep({
    projectId,
    lane: value.lane,
    executionId,
    slot: value.slot,
    claimId,
    nonce,
    fenceEpoch: value.fenceEpoch,
    runtimeGeneration: value.runtimeGeneration
  });
};

export const claimFenceV1MismatchedFields = (expectedFence, observedFence) => {
  const expected = normalizeClaimFenceV1(expectedFence);
  const observed = normalizeClaimFenceV1(observedFence);
  return Object.freeze(CLAIM_FENCE_FIELDS.filter((field) => (
    expected[field] !== observed[field]
  )));
};

export const claimFenceV1Equals = (expectedFence, observedFence) => (
  claimFenceV1MismatchedFields(expectedFence, observedFence).length === 0
);

// `expected` and `observed` are both mandatory and normalized independently.
// There is intentionally no fallback that derives expected identity from the
// currently observed record; doing so would erase the fence.
export const assertClaimFenceV1 = ({ expected, observed } = {}) => {
  if (expected === undefined || observed === undefined) {
    fail(
      'CLAIM_FENCE_EXPECTED_REQUIRED',
      'Claim fence assertion requires independent expected and observed values'
    );
  }
  const normalizedExpected = normalizeClaimFenceV1(expected);
  const normalizedObserved = normalizeClaimFenceV1(observed);
  const mismatchedFields = CLAIM_FENCE_FIELDS.filter((field) => (
    normalizedExpected[field] !== normalizedObserved[field]
  ));
  if (mismatchedFields.length > 0) throw new ClaimFenceRetiredError(mismatchedFields);
  return normalizedObserved;
};

export const normalizeClaimFenceStateV1 = (value) => {
  assertExactKeys(
    value,
    CLAIM_STATE_FIELDS,
    CLAIM_STATE_FIELD_SET,
    'ClaimFenceStateV1',
    'CLAIM_STATE_INVALID'
  );
  if (value.version !== CLAIM_STATE_VERSION
    || !CLAIM_STABLE_STATE_SET.has(value.stableState)
    || !(value.overlay === null || CLAIM_OVERLAY_SET.has(value.overlay))) {
    fail(
      'CLAIM_STATE_INVALID',
      'ClaimFenceStateV1 包含未知版本、稳定阶段或 overlay'
    );
  }
  if (value.stableState === 'completed' && value.overlay !== null) {
    fail(
      'CLAIM_STATE_INVALID',
      'completed 是无 overlay 的稳定终态'
    );
  }
  if (value.stableState === 'publishing' && value.overlay === 'retired') {
    fail(
      'CLAIM_PUBLISHING_RECOVERY_REQUIRED',
      'publishing claim 已有正式发布意图，必须恢复或完整性阻断，不能直接退休'
    );
  }
  if (value.overlay === 'failed_retryable'
    && CLAIM_STABLE_STATE_RANK[value.stableState]
      >= CLAIM_STABLE_STATE_RANK.image_started) {
    fail(
      'CLAIM_REQUEUE_FORBIDDEN',
      'image_started 或以后不得标记 failed_retryable/requeue',
      { stableState: value.stableState }
    );
  }
  return freezeDeep({
    version: CLAIM_STATE_VERSION,
    stableState: value.stableState,
    overlay: value.overlay
  });
};

export const initialClaimFenceStateV1 = () => freezeDeep({
  version: CLAIM_STATE_VERSION,
  stableState: 'claimed',
  overlay: null
});

const terminalKind = (state) => state.stableState === 'completed'
  ? 'completed'
  : state.overlay === 'retired'
    ? 'retired'
    : null;

export const advanceClaimFenceStableStateV1 = (currentState, nextStableState) => {
  const current = normalizeClaimFenceStateV1(currentState);
  if (!CLAIM_STABLE_STATE_SET.has(nextStableState)) {
    fail(
      'CLAIM_STATE_INVALID',
      'nextStableState 不是已知稳定阶段',
      { nextStableState }
    );
  }
  if (nextStableState === current.stableState) return current;
  const terminal = terminalKind(current);
  if (terminal !== null) {
    fail(
      'CLAIM_STATE_TERMINAL',
      `${terminal} claim 终态不可再变化`,
      { terminal }
    );
  }
  if (current.overlay !== null) {
    fail(
      'CLAIM_STATE_OVERLAY_ACTIVE',
      '存在异常 overlay 时必须先显式解决，不能推进稳定阶段',
      { overlay: current.overlay }
    );
  }
  const currentRank = CLAIM_STABLE_STATE_RANK[current.stableState];
  const nextRank = CLAIM_STABLE_STATE_RANK[nextStableState];
  if (nextRank !== currentRank + 1) {
    fail(
      'CLAIM_STATE_TRANSITION_INVALID',
      'Claim 稳定阶段只能单步单调推进，禁止跳级或回退',
      { currentStableState: current.stableState, nextStableState }
    );
  }
  return freezeDeep({
    version: CLAIM_STATE_VERSION,
    stableState: nextStableState,
    overlay: null
  });
};

export const applyClaimFenceOverlayV1 = (currentState, nextOverlay) => {
  const current = normalizeClaimFenceStateV1(currentState);
  if (!CLAIM_OVERLAY_SET.has(nextOverlay)) {
    fail(
      'CLAIM_STATE_INVALID',
      'nextOverlay 不是已知异常状态',
      { nextOverlay }
    );
  }
  if (current.overlay === nextOverlay) return current;
  const terminal = terminalKind(current);
  if (terminal !== null) {
    fail(
      'CLAIM_STATE_TERMINAL',
      `${terminal} claim 终态不可再变化`,
      { terminal }
    );
  }
  if (current.overlay !== null && nextOverlay !== 'retired') {
    fail(
      'CLAIM_STATE_OVERLAY_TRANSITION_INVALID',
      '异常 overlay 不得被另一 overlay 静默覆盖；必须先显式清除',
      { currentOverlay: current.overlay, nextOverlay }
    );
  }
  if (nextOverlay === 'retired' && current.stableState === 'publishing') {
    fail(
      'CLAIM_PUBLISHING_RECOVERY_REQUIRED',
      'publishing claim 已有正式发布意图，必须恢复或完整性阻断，不能直接退休'
    );
  }
  if (nextOverlay === 'failed_retryable'
    && CLAIM_STABLE_STATE_RANK[current.stableState]
      >= CLAIM_STABLE_STATE_RANK.image_started) {
    fail(
      'CLAIM_REQUEUE_FORBIDDEN',
      'image_started 或以后不得标记 failed_retryable/requeue',
      { stableState: current.stableState }
    );
  }
  return freezeDeep({
    version: CLAIM_STATE_VERSION,
    stableState: current.stableState,
    overlay: nextOverlay
  });
};

export const retireClaimFenceStateV1 = (currentState) => (
  applyClaimFenceOverlayV1(currentState, 'retired')
);

export const clearClaimFenceOverlayV1 = (currentState) => {
  const current = normalizeClaimFenceStateV1(currentState);
  if (current.overlay === null) return current;
  if (current.overlay === 'retired') {
    fail(
      'CLAIM_STATE_TERMINAL',
      'retired claim 终态不可清除'
    );
  }
  return freezeDeep({
    version: CLAIM_STATE_VERSION,
    stableState: current.stableState,
    overlay: null
  });
};

export const assertClaimFenceRequeueAllowedV1 = (currentState) => {
  const current = normalizeClaimFenceStateV1(currentState);
  if (current.overlay !== 'failed_retryable'
    || CLAIM_STABLE_STATE_RANK[current.stableState]
      >= CLAIM_STABLE_STATE_RANK.image_started) {
    fail(
      'CLAIM_REQUEUE_FORBIDDEN',
      '只有 image_started 前的 failed_retryable claim 可以重新入队',
      { stableState: current.stableState, overlay: current.overlay }
    );
  }
  return current;
};
