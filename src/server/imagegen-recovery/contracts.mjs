import {
  CLAIM_FENCE_FIELDS,
  normalizeClaimFenceV1
} from '../../../engine/scripts/lib/imagegen-claim-contract.mjs';
import {
  quarantineReasonRequiresProjectBlock,
  validateQuarantinedResults
} from '../builtin-generation/quarantined-result-contract.mjs';

export const RECOVERY_FENCE_VERSION = 1;

export const RECOVERY_FENCE_FIELDS = Object.freeze([
  'accountIdentityHash',
  'projectRootIdentity',
  ...CLAIM_FENCE_FIELDS
]);

export const FULL_RECOVERY_FENCE_FIELDS = RECOVERY_FENCE_FIELDS;

export const RECOVERY_PORT_VERDICTS = Object.freeze([
  'recovered',
  'retry_wait',
  'integrity_blocked',
  'project_integrity_blocked',
  'no_trusted_image'
]);

export const RECOVERY_DECISION_FIELDS = Object.freeze([
  'state',
  'detected',
  'recovered',
  'retryQueued',
  'blocked',
  'nextRetryAt',
  'message',
  'quarantinedResults',
  'blockedCount',
  'projectIntegrityBlocked'
]);

export const RECOVERY_SUMMARY_FIELDS = RECOVERY_DECISION_FIELDS;

const RECOVERY_FENCE_FIELD_SET = new Set(RECOVERY_FENCE_FIELDS);
const RECOVERY_DECISION_FIELD_SET = new Set(RECOVERY_DECISION_FIELDS);
const RECOVERY_PORT_VERDICT_SET = new Set(RECOVERY_PORT_VERDICTS);
const SHA256 = /^[a-f0-9]{64}$/u;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;
const MESSAGE_CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u;
const MAX_IDENTITY_LENGTH = 512;
const MAX_MESSAGE_LENGTH = 4_000;
const MAX_RECOVERY_COUNT = 50_000;

const isPlainRecord = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
};

const freezeDeep = (value, seen = new WeakSet()) => {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const entry of Object.values(value)) freezeDeep(entry, seen);
  return Object.isFrozen(value) ? value : Object.freeze(value);
};

const frozenDetails = (details) => freezeDeep({
  ...(isPlainRecord(details) ? details : {})
});

export class RecoveryContractError extends Error {
  constructor(code, message, { cause = null, details = {} } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'RecoveryContractError';
    this.code = code;
    this.details = frozenDetails(details);
  }
}

export class RecoveryFenceMismatchError extends RecoveryContractError {
  constructor(mismatchedFields) {
    const fields = Object.freeze([...mismatchedFields]);
    super(
      'RECOVERY_FENCE_MISMATCH',
      'Recovery fence 与权威 expected fence 不一致，当前结果没有项目写入资格',
      { details: { mismatchedFields: fields } }
    );
    this.name = 'RecoveryFenceMismatchError';
    this.mismatchedFields = fields;
  }
}

const fail = (code, message, details = {}, cause = null) => {
  throw new RecoveryContractError(code, message, { cause, details });
};

const inspectRecord = (value, allowedFields, allowedSet, label, code, {
  requireAll = true,
  requiredFields = allowedFields
} = {}) => {
  if (!isPlainRecord(value)) fail(code, `${label} 必须是 plain object`);
  let ownKeys;
  let descriptors;
  try {
    ownKeys = Reflect.ownKeys(value);
    descriptors = Object.getOwnPropertyDescriptors(value);
  } catch (cause) {
    fail(code, `${label} 无法安全读取`, {}, cause);
  }
  const unknownFields = ownKeys
    .filter((key) => typeof key !== 'string' || !allowedSet.has(key))
    .map((key) => String(key));
  const missingFields = requiredFields.filter((key) => !Object.hasOwn(descriptors, key));
  const invalidProperties = ownKeys
    .filter((key) => typeof key === 'string' && allowedSet.has(key))
    .filter((key) => {
      const descriptor = descriptors[key];
      return !descriptor.enumerable || !Object.hasOwn(descriptor, 'value');
    });
  if (unknownFields.length > 0 || missingFields.length > 0
    || invalidProperties.length > 0
    || (requireAll && ownKeys.length !== allowedFields.length)) {
    fail(code, `${label} 必须只包含固定 enumerable data fields`, {
      unknownFields,
      missingFields,
      invalidProperties
    });
  }
  return descriptors;
};

const safeProjectRootIdentity = (value) => {
  if (typeof value !== 'string' || value.length < 1
    || value.length > MAX_IDENTITY_LENGTH || value.trim() !== value
    || CONTROL_CHARACTERS.test(value)) {
    fail(
      'RECOVERY_FENCE_INVALID',
      'RecoveryFenceV1.projectRootIdentity 必须是非空、已 trim、无控制字符的安全字符串',
      { field: 'projectRootIdentity' }
    );
  }
  return value;
};

export const normalizeRecoveryFenceV1 = (value) => {
  const descriptors = inspectRecord(
    value,
    RECOVERY_FENCE_FIELDS,
    RECOVERY_FENCE_FIELD_SET,
    'RecoveryFenceV1',
    'RECOVERY_FENCE_INVALID'
  );
  const accountIdentityHash = descriptors.accountIdentityHash.value;
  if (typeof accountIdentityHash !== 'string' || !SHA256.test(accountIdentityHash)) {
    fail(
      'RECOVERY_FENCE_INVALID',
      'RecoveryFenceV1.accountIdentityHash 必须是 64 位小写 SHA-256',
      { field: 'accountIdentityHash' }
    );
  }
  const projectRootIdentity = safeProjectRootIdentity(
    descriptors.projectRootIdentity.value
  );
  let claimFence;
  try {
    claimFence = normalizeClaimFenceV1(Object.fromEntries(
      CLAIM_FENCE_FIELDS.map((field) => [field, descriptors[field].value])
    ));
  } catch (cause) {
    fail(
      'RECOVERY_FENCE_INVALID',
      'RecoveryFenceV1 的 ClaimFenceV1 部分无效',
      {},
      cause
    );
  }
  return freezeDeep({
    accountIdentityHash,
    projectRootIdentity,
    ...claimFence
  });
};

export const recoveryFenceV1ToClaimFenceV1 = (value) => {
  const normalized = normalizeRecoveryFenceV1(value);
  return normalizeClaimFenceV1(Object.fromEntries(
    CLAIM_FENCE_FIELDS.map((field) => [field, normalized[field]])
  ));
};

export const extractClaimFenceV1 = recoveryFenceV1ToClaimFenceV1;

export const recoveryFenceV1MismatchedFields = (expectedFence, observedFence) => {
  const expected = normalizeRecoveryFenceV1(expectedFence);
  const observed = normalizeRecoveryFenceV1(observedFence);
  return Object.freeze(RECOVERY_FENCE_FIELDS.filter((field) => (
    expected[field] !== observed[field]
  )));
};

export const recoveryFenceV1Equals = (expectedFence, observedFence) => (
  recoveryFenceV1MismatchedFields(expectedFence, observedFence).length === 0
);

export const assertRecoveryFenceV1 = (input) => {
  const fields = Object.freeze(['expected', 'observed']);
  const descriptors = inspectRecord(
    input,
    fields,
    new Set(fields),
    'Recovery fence assertion',
    'RECOVERY_FENCE_EXPECTED_REQUIRED'
  );
  const expected = normalizeRecoveryFenceV1(descriptors.expected.value);
  const observed = normalizeRecoveryFenceV1(descriptors.observed.value);
  const mismatchedFields = RECOVERY_FENCE_FIELDS.filter((field) => (
    expected[field] !== observed[field]
  ));
  if (mismatchedFields.length > 0) {
    throw new RecoveryFenceMismatchError(mismatchedFields);
  }
  return observed;
};

const recoveryCount = (value, field) => {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_RECOVERY_COUNT) {
    fail(
      'RECOVERY_PORT_DECISION_INVALID',
      `RecoveryPort decision.${field} 必须是 0..${MAX_RECOVERY_COUNT} 的安全整数`,
      { field }
    );
  }
  return value;
};

const canonicalTimeOrNull = (value) => {
  if (value === null) return null;
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    fail('RECOVERY_PORT_DECISION_INVALID', 'nextRetryAt 必须是 canonical ISO 时间或 null');
  }
  const canonical = new Date(value).toISOString();
  if (canonical !== value) {
    fail('RECOVERY_PORT_DECISION_INVALID', 'nextRetryAt 必须是 canonical ISO 时间或 null');
  }
  return canonical;
};

const recoveryMessage = (value) => {
  if (typeof value !== 'string' || value.length > MAX_MESSAGE_LENGTH
    || MESSAGE_CONTROL_CHARACTERS.test(value)) {
    fail('RECOVERY_PORT_DECISION_INVALID', 'message 必须是有界、无危险控制字符的字符串');
  }
  return value;
};

const projectBlockFromResults = (quarantinedResults) => quarantinedResults.some(
  (result) => quarantineReasonRequiresProjectBlock(result.reasonCode)
);

const assertDecisionStateConsistency = ({
  state,
  detected,
  recovered,
  blocked,
  nextRetryAt,
  projectIntegrityBlocked
}) => {
  if (detected < recovered + blocked) {
    fail(
      'RECOVERY_PORT_DECISION_INVALID',
      'detected 不得小于 recovered 与 blocked 之和'
    );
  }
  if (state === 'project_integrity_blocked') {
    if (!projectIntegrityBlocked || nextRetryAt !== null) {
      fail(
        'RECOVERY_PORT_DECISION_INVALID',
        'project_integrity_blocked 必须携带持久项目 gate 且不得安排自动重试'
      );
    }
    return;
  }
  if (projectIntegrityBlocked) {
    fail(
      'RECOVERY_PORT_DECISION_INVALID',
      '项目 gate 存在时 state 必须是 project_integrity_blocked'
    );
  }
  if (state === 'integrity_blocked') {
    if (blocked < 1 || nextRetryAt !== null) {
      fail(
        'RECOVERY_PORT_DECISION_INVALID',
        'integrity_blocked 必须携带 claim 局部隔离证据且不得安排自动重试'
      );
    }
    return;
  }
  if (state === 'retry_wait') {
    if (nextRetryAt === null) {
      fail('RECOVERY_PORT_DECISION_INVALID', 'retry_wait 必须携带 nextRetryAt');
    }
    return;
  }
  if (blocked !== 0) {
    fail(
      'RECOVERY_PORT_DECISION_INVALID',
      '只有 retry_wait 或 integrity verdict 可以携带 blocked 结果'
    );
  }
  if (nextRetryAt !== null) {
    fail(
      'RECOVERY_PORT_DECISION_INVALID',
      '只有 retry_wait 可以携带 nextRetryAt'
    );
  }
  if (state === 'recovered' && recovered < 1 && detected !== 0) {
    fail(
      'RECOVERY_PORT_DECISION_INVALID',
      'recovered verdict 有检测项时必须至少恢复一项'
    );
  }
  if (state === 'no_trusted_image' && recovered !== 0) {
    fail('RECOVERY_PORT_DECISION_INVALID', 'no_trusted_image 不得声称已恢复图片');
  }
};

export const normalizeRecoveryPortDecision = (value) => {
  const descriptors = inspectRecord(
    value,
    RECOVERY_DECISION_FIELDS,
    RECOVERY_DECISION_FIELD_SET,
    'RecoveryPort decision',
    'RECOVERY_PORT_DECISION_INVALID'
  );
  const state = descriptors.state.value;
  if (!RECOVERY_PORT_VERDICT_SET.has(state)) {
    fail('RECOVERY_PORT_DECISION_INVALID', 'RecoveryPort decision.state 不受支持');
  }
  const detected = recoveryCount(descriptors.detected.value, 'detected');
  const recovered = recoveryCount(descriptors.recovered.value, 'recovered');
  const retryQueued = recoveryCount(descriptors.retryQueued.value, 'retryQueued');
  const blocked = recoveryCount(descriptors.blocked.value, 'blocked');
  const blockedCount = recoveryCount(descriptors.blockedCount.value, 'blockedCount');
  if (retryQueued !== 0) {
    fail(
      'RECOVERY_PORT_DECISION_INVALID',
      'RecoveryPort 不得自动 requeue；retryQueued 必须恒为 0'
    );
  }
  const nextRetryAt = canonicalTimeOrNull(descriptors.nextRetryAt.value);
  const message = recoveryMessage(descriptors.message.value);
  let quarantinedResults;
  try {
    quarantinedResults = validateQuarantinedResults(
      descriptors.quarantinedResults.value
    );
  } catch (cause) {
    fail(
      'RECOVERY_PORT_DECISION_INVALID',
      'quarantinedResults 不符合统一隔离合同',
      {},
      cause
    );
  }
  if (blocked !== quarantinedResults.length || blockedCount !== blocked) {
    fail(
      'RECOVERY_PORT_DECISION_INVALID',
      'blocked、blockedCount 与 quarantinedResults 数量必须一致'
    );
  }
  const expectedProjectBlock = projectBlockFromResults(quarantinedResults);
  const projectIntegrityBlocked = descriptors.projectIntegrityBlocked.value;
  if (typeof projectIntegrityBlocked !== 'boolean'
    || (expectedProjectBlock && !projectIntegrityBlocked)) {
    fail(
      'RECOVERY_PORT_DECISION_INVALID',
      '项目级隔离原因必须对应持久 projectIntegrityBlocked gate'
    );
  }
  assertDecisionStateConsistency({
    state,
    detected,
    recovered,
    blocked,
    nextRetryAt,
    projectIntegrityBlocked
  });
  return freezeDeep({
    state,
    detected,
    recovered,
    retryQueued,
    blocked,
    nextRetryAt,
    message,
    quarantinedResults,
    blockedCount,
    projectIntegrityBlocked
  });
};

export const normalizeRecoverySummary = normalizeRecoveryPortDecision;

export const createRecoveryPortDecision = (input) => {
  const descriptors = inspectRecord(
    input,
    RECOVERY_DECISION_FIELDS,
    RECOVERY_DECISION_FIELD_SET,
    'RecoveryPort decision input',
    'RECOVERY_PORT_DECISION_INVALID',
    {
      requireAll: false,
      requiredFields: ['state', 'detected', 'message']
    }
  );
  const rawQuarantinedResults = descriptors.quarantinedResults?.value ?? [];
  let quarantinedResults;
  try {
    quarantinedResults = validateQuarantinedResults(rawQuarantinedResults);
  } catch (cause) {
    fail(
      'RECOVERY_PORT_DECISION_INVALID',
      'quarantinedResults 不符合统一隔离合同',
      {},
      cause
    );
  }
  const derivedBlocked = quarantinedResults.length;
  const derivedProjectBlock = projectBlockFromResults(quarantinedResults);
  return normalizeRecoveryPortDecision({
    state: descriptors.state.value,
    detected: descriptors.detected.value,
    recovered: descriptors.recovered?.value ?? 0,
    retryQueued: descriptors.retryQueued?.value ?? 0,
    blocked: descriptors.blocked?.value ?? derivedBlocked,
    nextRetryAt: descriptors.nextRetryAt?.value ?? null,
    message: descriptors.message.value,
    quarantinedResults,
    blockedCount: descriptors.blockedCount?.value ?? derivedBlocked,
    projectIntegrityBlocked: descriptors.projectIntegrityBlocked?.value
      ?? derivedProjectBlock
  });
};
