import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, parse, resolve } from 'node:path';

import {
  validateManagedClaimId,
  validateManagedExecutionId,
  validateManagedLane,
  validateManagedProjectId
} from '../managed-codex-workspace/contracts.mjs';
import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';

const STATE_VERSION = 1;
const MAX_ACTIVE_ATTEMPTS = 4;
const MAX_STATE_BYTES = 16 * 1024 * 1024;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u;
const RUNTIME_GENERATION = /^[a-f0-9]{32}$/u;
const UNIT_KINDS = new Set(['page', 'reference']);
const TURN_OUTCOMES = new Set(['started', 'rejected', 'uncertain']);
const SETTLEMENT_OUTCOMES = new Set(['completed', 'classification_failed']);

const targetOperations = new Map();

const isRecord = (value) => value !== null && typeof value === 'object'
  && !Array.isArray(value);

const exactKeys = (value, keys) => isRecord(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');

const clone = (value) => structuredClone(value);

const deepFreeze = (value) => {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const entry of Object.values(value)) deepFreeze(entry);
  return Object.freeze(value);
};

const cloneFrozen = (value) => deepFreeze(clone(value));

export class PromptBranchClassificationAttemptStoreError extends Error {
  constructor(code, message, { details = null, cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'PromptBranchClassificationAttemptStoreError';
    this.code = code;
    this.details = details;
  }
}

const fail = (code, message, options = undefined) => {
  throw new PromptBranchClassificationAttemptStoreError(code, message, options);
};

const safeText = (value, label, maximumLength = 512) => {
  if (typeof value !== 'string' || value.length === 0 || value.length > maximumLength
    || value.trim() !== value || CONTROL_CHARACTER.test(value)) {
    throw new TypeError(`${label} must be non-empty control-safe text`);
  }
  return value;
};

const nullableSafeText = (value, label, maximumLength = 512) => (
  value === null ? null : safeText(value, label, maximumLength)
);

const timestamp = (now) => {
  const value = now();
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError('now must return a non-negative safe integer timestamp');
  }
  return value;
};

const canonicalJsonValue = (value, seen = new Set()) => {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'object') {
    throw new TypeError('attempt evidence must contain only JSON values');
  }
  if (seen.has(value)) throw new TypeError('attempt evidence cannot contain cycles');
  seen.add(value);
  if (Array.isArray(value)) {
    const result = value.map((entry) => canonicalJsonValue(entry, seen));
    seen.delete(value);
    return result;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError('attempt evidence must contain only plain JSON objects');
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

const comparablePath = (value) => {
  const normalized = resolve(value).replace(/^\\\\\?\\/u, '');
  return process.platform === 'win32'
    ? normalized.toLocaleLowerCase('en-US')
    : normalized;
};

const normalizeStateFile = (value) => {
  if (typeof value !== 'string' || !value || value.includes('\0') || !isAbsolute(value)) {
    throw new TypeError('stateFile must be an absolute canonical file path');
  }
  const normalized = resolve(value);
  if (normalized !== value || normalized === parse(normalized).root) {
    throw new TypeError('stateFile must be canonical and cannot be a filesystem root');
  }
  return normalized;
};

const assertPlainParent = async (stateFile) => {
  const parent = resolve(stateFile, '..');
  let info;
  try {
    info = await lstat(parent);
  } catch (cause) {
    fail('CODEX_CLASSIFICATION_ATTEMPT_STORE_UNAVAILABLE', '分类 attempt 状态目录不可用', {
      cause
    });
  }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    fail('CODEX_CLASSIFICATION_ATTEMPT_STORE_UNSAFE', '分类 attempt 状态目录不是普通目录');
  }
  let canonical;
  try {
    canonical = await realpath(parent);
  } catch (cause) {
    fail('CODEX_CLASSIFICATION_ATTEMPT_STORE_UNAVAILABLE', '分类 attempt 状态目录无法解析', {
      cause
    });
  }
  if (comparablePath(canonical) !== comparablePath(parent)) {
    fail('CODEX_CLASSIFICATION_ATTEMPT_STORE_UNSAFE', '分类 attempt 状态目录存在重解析路径');
  }
};

const lstatOrNull = async (target) => {
  try {
    return await lstat(target);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
};

const normalizeIdentity = (value) => {
  if (!exactKeys(value, [
    'version', 'projectId', 'lane', 'executionId', 'claimId', 'unitKind', 'unitKey',
    'retryIndex', 'runtimeGeneration', 'createdAt'
  ]) || value.version !== 1 || !UNIT_KINDS.has(value.unitKind)
    || !Number.isSafeInteger(value.retryIndex) || value.retryIndex < 0 || value.retryIndex > 1
    || !Number.isSafeInteger(value.createdAt) || value.createdAt < 0
    || typeof value.runtimeGeneration !== 'string'
    || !RUNTIME_GENERATION.test(value.runtimeGeneration)) {
    fail('CODEX_CLASSIFICATION_ATTEMPT_IDENTITY_INVALID', '分类 attempt identity 结构无效');
  }
  return {
    version: 1,
    projectId: validateManagedProjectId(value.projectId),
    lane: validateManagedLane(value.lane),
    executionId: validateManagedExecutionId(value.executionId),
    claimId: validateManagedClaimId(value.claimId),
    unitKind: value.unitKind,
    unitKey: safeText(value.unitKey, 'unitKey', 512),
    retryIndex: value.retryIndex,
    runtimeGeneration: value.runtimeGeneration,
    createdAt: value.createdAt
  };
};

const sameIdentity = (left, right) => hashJson(normalizeIdentity(left)) === hashJson(normalizeIdentity(right));

const normalizeReconciliation = (value, identity) => {
  if (!exactKeys(value, [
    'version', 'attemptIdentity', 'threadId', 'cwd', 'source', 'createdAt',
    'requestStartedAtMs', 'observedAtMs', 'baselineThreadIds', 'triggerCode'
  ]) || value.version !== 1 || !sameIdentity(value.attemptIdentity, identity)
    || value.source !== 'appServer'
    || !Number.isSafeInteger(value.createdAt) || value.createdAt < 0
    || !Number.isSafeInteger(value.requestStartedAtMs) || value.requestStartedAtMs < 0
    || !Number.isSafeInteger(value.observedAtMs)
    || value.observedAtMs < value.requestStartedAtMs
    || !Array.isArray(value.baselineThreadIds)
    || value.baselineThreadIds.length > 100_000) {
    fail(
      'CODEX_CLASSIFICATION_RECONCILIATION_INVALID',
      'thread/start reconciliation 证据结构或 attempt identity 无效'
    );
  }
  const threadId = safeText(value.threadId, 'reconciliation.threadId', 512);
  const cwd = safeText(value.cwd, 'reconciliation.cwd', 32_768);
  const baselineThreadIds = value.baselineThreadIds.map((entry) => (
    safeText(entry, 'reconciliation.baselineThreadIds[]', 512)
  ));
  if (new Set(baselineThreadIds).size !== baselineThreadIds.length
    || [...baselineThreadIds].sort().join('\0') !== baselineThreadIds.join('\0')
    || value.createdAt < Math.floor(value.requestStartedAtMs / 1_000)
    || value.createdAt > Math.floor(value.observedAtMs / 1_000)) {
    fail(
      'CODEX_CLASSIFICATION_RECONCILIATION_INVALID',
      'thread/start reconciliation 候选窗口或 baseline 身份无效'
    );
  }
  const triggerCode = nullableSafeText(
    value.triggerCode,
    'reconciliation.triggerCode',
    256
  );
  return {
    version: 1,
    attemptIdentity: normalizeIdentity(value.attemptIdentity),
    threadId,
    cwd,
    source: 'appServer',
    createdAt: value.createdAt,
    requestStartedAtMs: value.requestStartedAtMs,
    observedAtMs: value.observedAtMs,
    baselineThreadIds,
    triggerCode
  };
};

const normalizeAttempt = (value) => {
  if (!exactKeys(value, [
    'identity', 'threadId', 'cwd', 'reconciliation', 'invocationRegisteredAt',
    'turnOutcome', 'turnId', 'turnDetails', 'preparationFailure', 'settlement',
    'threadArchivedAt', 'cleanupFailure', 'updatedAt'
  ]) || !Number.isSafeInteger(value.updatedAt) || value.updatedAt < 0
    || !(value.threadId === null || typeof value.threadId === 'string')
    || !(value.cwd === null || typeof value.cwd === 'string')
    || !(value.invocationRegisteredAt === null
      || (Number.isSafeInteger(value.invocationRegisteredAt) && value.invocationRegisteredAt >= 0))
    || !(value.turnOutcome === null || TURN_OUTCOMES.has(value.turnOutcome))
    || !(value.turnId === null || typeof value.turnId === 'string')
    || !(value.threadArchivedAt === null
      || (Number.isSafeInteger(value.threadArchivedAt) && value.threadArchivedAt >= 0))) {
    fail('CODEX_CLASSIFICATION_ATTEMPT_STATE_INVALID', '分类 attempt 持久化记录结构无效');
  }
  const attempt = clone(value);
  attempt.identity = normalizeIdentity(attempt.identity);
  if (attempt.updatedAt < attempt.identity.createdAt) {
    fail('CODEX_CLASSIFICATION_ATTEMPT_STATE_INVALID', '分类 attempt 更新时间早于创建时间');
  }
  if (attempt.threadId !== null) safeText(attempt.threadId, 'threadId', 512);
  if (attempt.cwd !== null) safeText(attempt.cwd, 'cwd', 32_768);
  if (attempt.turnId !== null) safeText(attempt.turnId, 'turnId', 512);
  if (attempt.reconciliation !== null) {
    attempt.reconciliation = normalizeReconciliation(attempt.reconciliation, attempt.identity);
    if ((attempt.threadId !== null && attempt.threadId !== attempt.reconciliation.threadId)
      || (attempt.cwd !== null && attempt.cwd !== attempt.reconciliation.cwd)) {
      fail('CODEX_CLASSIFICATION_ATTEMPT_STATE_INVALID', 'reconciliation 与已绑定 invocation 身份冲突');
    }
  }
  if (attempt.turnOutcome === 'started' && attempt.turnId === null) {
    fail('CODEX_CLASSIFICATION_ATTEMPT_STATE_INVALID', '已启动 turn 缺少 turnId');
  }
  if (attempt.turnOutcome !== 'started' && attempt.turnId !== null
    && attempt.turnOutcome !== 'uncertain') {
    fail('CODEX_CLASSIFICATION_ATTEMPT_STATE_INVALID', 'turnId 与 turn 终态不一致');
  }
  if (attempt.invocationRegisteredAt !== null
    && (attempt.threadId === null || attempt.cwd === null)) {
    fail('CODEX_CLASSIFICATION_ATTEMPT_STATE_INVALID', 'invocation 登记缺少 thread/cwd');
  }
  if (attempt.invocationRegisteredAt !== null
    && (attempt.invocationRegisteredAt < attempt.identity.createdAt
      || attempt.invocationRegisteredAt > attempt.updatedAt)) {
    fail('CODEX_CLASSIFICATION_ATTEMPT_STATE_INVALID', 'invocation 登记时间顺序无效');
  }
  if (attempt.turnOutcome === null && (attempt.turnId !== null || attempt.turnDetails !== null)) {
    fail('CODEX_CLASSIFICATION_ATTEMPT_STATE_INVALID', '未产生 turn 终态却保存了 turn 证据');
  }
  if (attempt.turnOutcome !== null && !isRecord(attempt.turnDetails)) {
    fail('CODEX_CLASSIFICATION_ATTEMPT_STATE_INVALID', 'turn 终态缺少结构化证据');
  }
  if (attempt.settlement !== null) {
    if (!exactKeys(attempt.settlement, [
      'outcome', 'threadId', 'turnId', 'unit', 'retryIndex', 'businessProofSha256',
      'businessCommitted', 'capacityReleased', 'settledAt'
    ]) || !SETTLEMENT_OUTCOMES.has(attempt.settlement.outcome)
      || !(attempt.settlement.threadId === null
        || typeof attempt.settlement.threadId === 'string')
      || !(attempt.settlement.turnId === null
        || typeof attempt.settlement.turnId === 'string')
      || !exactKeys(attempt.settlement.unit, ['kind', 'key'])
      || attempt.settlement.unit.kind !== attempt.identity.unitKind
      || attempt.settlement.unit.key !== attempt.identity.unitKey
      || attempt.settlement.retryIndex !== attempt.identity.retryIndex
      || attempt.settlement.threadId !== attempt.threadId
      || attempt.settlement.turnId !== attempt.turnId
      || attempt.settlement.businessCommitted !== true
      || attempt.settlement.capacityReleased !== true
      || typeof attempt.settlement.businessProofSha256 !== 'string'
      || !/^[a-f0-9]{64}$/u.test(attempt.settlement.businessProofSha256)
      || !Number.isSafeInteger(attempt.settlement.settledAt)
      || attempt.settlement.settledAt < 0
      || attempt.settlement.settledAt < attempt.identity.createdAt
      || attempt.settlement.settledAt > attempt.updatedAt
      || attempt.turnOutcome === 'uncertain'
      || (attempt.settlement.outcome === 'completed'
        && attempt.turnOutcome !== 'started')) {
      fail('CODEX_CLASSIFICATION_ATTEMPT_STATE_INVALID', '分类 attempt settlement 证明无效');
    }
    if (attempt.settlement.threadId !== null) {
      safeText(attempt.settlement.threadId, 'settlement.threadId', 512);
    }
    if (attempt.settlement.turnId !== null) {
      safeText(attempt.settlement.turnId, 'settlement.turnId', 512);
    }
  }
  if (attempt.threadArchivedAt !== null
    && (attempt.settlement === null
      || attempt.threadArchivedAt < attempt.settlement.settledAt
      || attempt.threadArchivedAt > attempt.updatedAt)) {
    fail('CODEX_CLASSIFICATION_ATTEMPT_STATE_INVALID', '线程归档时间或 settlement 顺序无效');
  }
  if (attempt.cleanupFailure !== null && attempt.settlement === null) {
    fail('CODEX_CLASSIFICATION_ATTEMPT_STATE_INVALID', '业务 settlement 前不得存在终态清理记录');
  }
  return attempt;
};

const emptyState = () => ({
  version: STATE_VERSION,
  capacityLimit: MAX_ACTIVE_ATTEMPTS,
  activeClaimIds: [],
  attempts: []
});

const normalizeState = (value) => {
  if (!exactKeys(value, ['version', 'capacityLimit', 'activeClaimIds', 'attempts'])
    || value.version !== STATE_VERSION || value.capacityLimit !== MAX_ACTIVE_ATTEMPTS
    || !Array.isArray(value.activeClaimIds) || !Array.isArray(value.attempts)
    || new Set(value.activeClaimIds).size !== value.activeClaimIds.length
    || value.activeClaimIds.some((claimId) => validateManagedClaimId(claimId) !== claimId)) {
    fail('CODEX_CLASSIFICATION_ATTEMPT_STATE_INVALID', '分类 attempt store 状态结构无效');
  }
  const attempts = value.attempts.map(normalizeAttempt);
  const claims = new Set();
  const boundThreads = new Set();
  for (const attempt of attempts) {
    if (claims.has(attempt.identity.claimId)) {
      fail('CODEX_CLASSIFICATION_ATTEMPT_ID_REUSED', '分类 attempt claimId 被重复使用');
    }
    claims.add(attempt.identity.claimId);
    if (attempt.threadId !== null) {
      if (boundThreads.has(attempt.threadId)) {
        fail('CODEX_CLASSIFICATION_THREAD_REUSED', 'Codex thread 被多个 classification attempt 绑定');
      }
      boundThreads.add(attempt.threadId);
    }
  }
  const expectedActive = attempts
    .filter((attempt) => attempt.settlement === null)
    .map((attempt) => attempt.identity.claimId)
    .sort();
  const actualActive = [...value.activeClaimIds].sort();
  if (expectedActive.join('\0') !== actualActive.join('\0')
    || actualActive.length > MAX_ACTIVE_ATTEMPTS) {
    fail('CODEX_CLASSIFICATION_ATTEMPT_CAPACITY_INVALID', '分类 attempt 容量证明与活动 claim 不一致');
  }
  return { ...value, activeClaimIds: [...value.activeClaimIds], attempts };
};

const readState = async (stateFile) => {
  const info = await lstatOrNull(stateFile);
  if (info === null) return null;
  if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > MAX_STATE_BYTES) {
    fail('CODEX_CLASSIFICATION_ATTEMPT_STORE_UNSAFE', '分类 attempt 状态文件不安全');
  }
  try {
    return normalizeState(JSON.parse(await readFile(stateFile, 'utf8')));
  } catch (cause) {
    if (cause instanceof PromptBranchClassificationAttemptStoreError) throw cause;
    fail('CODEX_CLASSIFICATION_ATTEMPT_STATE_INVALID', '分类 attempt 状态文件无法验证', {
      cause
    });
  }
};

const withTargetOperation = async (target, operation) => {
  const previous = targetOperations.get(target) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(operation);
  targetOperations.set(target, current);
  try {
    return await current;
  } finally {
    if (targetOperations.get(target) === current) targetOperations.delete(target);
  }
};

const requireAttempt = (state, rawIdentity) => {
  const identity = normalizeIdentity(rawIdentity);
  const attempt = state.attempts.find(({ identity: saved }) => saved.claimId === identity.claimId);
  if (!attempt || !sameIdentity(attempt.identity, identity)) {
    fail(
      attempt ? 'CODEX_CLASSIFICATION_ATTEMPT_SCOPE_MISMATCH' : 'CODEX_CLASSIFICATION_ATTEMPT_NOT_FOUND',
      attempt ? 'classification attempt identity 与已保存 claim 不一致' : 'classification attempt 不存在'
    );
  }
  return attempt;
};

const assertMutable = (attempt) => {
  if (attempt.settlement !== null) {
    fail('CODEX_CLASSIFICATION_ATTEMPT_SETTLED', 'classification attempt 已进入不可变终态');
  }
};

const requireBoundThread = (attempt, threadId) => {
  const fixedThreadId = safeText(threadId, 'threadId', 512);
  if (attempt.threadId !== fixedThreadId) {
    fail('CODEX_CLASSIFICATION_THREAD_MISMATCH', 'classification attempt 的 threadId 不匹配');
  }
  return fixedThreadId;
};

const exactUnit = (value, identity) => {
  if (!exactKeys(value, ['kind', 'key']) || value.kind !== identity.unitKind
    || value.key !== identity.unitKey) {
    fail('CODEX_CLASSIFICATION_ATTEMPT_SCOPE_MISMATCH', 'classification unit 与 claim identity 不一致');
  }
  return { kind: value.kind, key: value.key };
};

export function createPromptBranchClassificationAttemptStore({
  stateFile: rawStateFile,
  now = () => Date.now(),
  createClaimId = () => `classification-${randomUUID()}`
} = {}) {
  const stateFile = normalizeStateFile(rawStateFile);
  if (typeof now !== 'function' || typeof createClaimId !== 'function') {
    throw new TypeError('attempt store dependencies are invalid');
  }

  const initialize = async () => withTargetOperation(stateFile, async () => {
    await assertPlainParent(stateFile);
    const current = await readState(stateFile);
    if (current) return current;
    await writeJsonFileAtomic(stateFile, emptyState());
    return normalizeState(await readState(stateFile));
  });

  const mutate = async (operation) => withTargetOperation(stateFile, async () => {
    await assertPlainParent(stateFile);
    const state = await readState(stateFile);
    if (!state) {
      fail('CODEX_CLASSIFICATION_ATTEMPT_STORE_UNINITIALIZED', '分类 attempt store 尚未初始化');
    }
    const result = await operation(state);
    const normalized = normalizeState(state);
    await writeJsonFileAtomic(stateFile, normalized);
    return result;
  });

  const inspect = async () => withTargetOperation(stateFile, async () => {
    await assertPlainParent(stateFile);
    const state = await readState(stateFile);
    if (!state) {
      fail('CODEX_CLASSIFICATION_ATTEMPT_STORE_UNINITIALIZED', '分类 attempt store 尚未初始化');
    }
    return cloneFrozen(state);
  });

  const attemptIdentityFactory = async (context) => mutate(async (state) => {
    if (!exactKeys(context, [
      'version', 'projectId', 'lane', 'executionId', 'unitKind', 'unitKey',
      'retryIndex', 'runtimeGeneration'
    ]) || context.version !== 1 || !UNIT_KINDS.has(context.unitKind)
      || !Number.isSafeInteger(context.retryIndex) || context.retryIndex < 0
      || context.retryIndex > 1 || typeof context.runtimeGeneration !== 'string'
      || !RUNTIME_GENERATION.test(context.runtimeGeneration)) {
      throw new TypeError('classification attempt identity context is invalid');
    }
    if (state.activeClaimIds.length >= MAX_ACTIVE_ATTEMPTS) {
      fail('CODEX_CLASSIFICATION_CAPACITY_EXHAUSTED', '全局 classification attempt 容量已满', {
        details: { capacityLimit: MAX_ACTIVE_ATTEMPTS }
      });
    }
    const identity = normalizeIdentity({
      version: 1,
      projectId: validateManagedProjectId(context.projectId),
      lane: validateManagedLane(context.lane),
      executionId: validateManagedExecutionId(context.executionId),
      claimId: validateManagedClaimId(createClaimId(cloneFrozen(context))),
      unitKind: context.unitKind,
      unitKey: safeText(context.unitKey, 'unitKey', 512),
      retryIndex: context.retryIndex,
      runtimeGeneration: context.runtimeGeneration,
      createdAt: timestamp(now)
    });
    if (state.attempts.some(({ identity: saved }) => saved.claimId === identity.claimId)) {
      fail('CODEX_CLASSIFICATION_ATTEMPT_ID_REUSED', '分类 attempt claimId 不得重复使用');
    }
    state.activeClaimIds.push(identity.claimId);
    state.attempts.push({
      identity,
      threadId: null,
      cwd: null,
      reconciliation: null,
      invocationRegisteredAt: null,
      turnOutcome: null,
      turnId: null,
      turnDetails: null,
      preparationFailure: null,
      settlement: null,
      threadArchivedAt: null,
      cleanupFailure: null,
      updatedAt: identity.createdAt
    });
    return cloneFrozen(identity);
  });

  const attemptLedgerFactory = async ({ attemptIdentity, unit, retryIndex } = {}) => {
    const identity = normalizeIdentity(attemptIdentity);
    exactUnit(unit, identity);
    if (retryIndex !== identity.retryIndex) {
      fail('CODEX_CLASSIFICATION_ATTEMPT_SCOPE_MISMATCH', 'classification retryIndex 不匹配');
    }
    await inspect().then((state) => requireAttempt(state, identity));

    const update = (operation) => mutate(async (state) => {
      const attempt = requireAttempt(state, identity);
      const result = await operation(attempt, state);
      attempt.updatedAt = timestamp(now);
      return result;
    });

    return Object.freeze({
      async recordThreadId(record) {
        return update((attempt, state) => {
          assertMutable(attempt);
          if (!isRecord(record) || !sameIdentity(record.attemptIdentity, identity)) {
            fail('CODEX_CLASSIFICATION_ATTEMPT_SCOPE_MISMATCH', 'thread bind identity 不匹配');
          }
          const threadId = safeText(record.threadId, 'threadId', 512);
          const cwd = safeText(record.cwd, 'cwd', 32_768);
          if (typeof record.reconciled !== 'boolean') {
            fail('CODEX_CLASSIFICATION_RECONCILIATION_INVALID', 'thread bind 缺少明确 reconciled 状态');
          }
          if (record.reconciled) {
            if (attempt.reconciliation === null
              || attempt.reconciliation.threadId !== threadId
              || attempt.reconciliation.cwd !== cwd) {
              fail(
                'CODEX_CLASSIFICATION_RECONCILIATION_REQUIRED',
                '对账得到的 thread 必须先持久化 exact reconciliation proof'
              );
            }
          } else if (attempt.reconciliation !== null) {
            fail(
              'CODEX_CLASSIFICATION_RECONCILIATION_CONFLICT',
              '已有 reconciliation proof 的 thread 不能按直接响应绑定'
            );
          }
          if (state.attempts.some((candidate) => candidate !== attempt
            && candidate.threadId === threadId)) return false;
          if (attempt.threadId !== null && attempt.threadId !== threadId) return false;
          attempt.threadId = threadId;
          return true;
        });
      },
      async recordInvocationRegistered(record) {
        return update((attempt) => {
          assertMutable(attempt);
          if (!isRecord(record) || !sameIdentity(record.attemptIdentity, identity)) {
            fail('CODEX_CLASSIFICATION_ATTEMPT_SCOPE_MISMATCH', 'invocation identity 不匹配');
          }
          const threadId = requireBoundThread(attempt, record.threadId);
          const cwd = safeText(record.cwd, 'cwd', 32_768);
          if (attempt.reconciliation !== null && attempt.reconciliation.cwd !== cwd) {
            fail('CODEX_CLASSIFICATION_INVOCATION_CONFLICT', 'invocation cwd 与 reconciliation proof 不一致');
          }
          if (attempt.invocationRegisteredAt !== null) {
            if (attempt.cwd !== cwd || attempt.threadId !== threadId) {
              fail('CODEX_CLASSIFICATION_INVOCATION_CONFLICT', 'invocation_registered 重复写入冲突');
            }
            return;
          }
          if (attempt.turnOutcome !== null) {
            fail('CODEX_CLASSIFICATION_LIFECYCLE_CONFLICT', 'turn 终态早于 invocation_registered');
          }
          attempt.cwd = cwd;
          attempt.invocationRegisteredAt = timestamp(now);
        });
      },
      async recordThreadReconciliation(record) {
        return update((attempt, state) => {
          assertMutable(attempt);
          if (!isRecord(record) || !sameIdentity(record.attemptIdentity, identity)) {
            fail('CODEX_CLASSIFICATION_ATTEMPT_SCOPE_MISMATCH', 'thread reconciliation identity 不匹配');
          }
          const proof = normalizeReconciliation(record, identity);
          const threadId = proof.threadId;
          if (state.attempts.some((candidate) => candidate !== attempt
            && candidate.threadId === threadId)) {
            fail('CODEX_CLASSIFICATION_THREAD_REUSED', 'reconciliation thread 已绑定其他 attempt');
          }
          if (attempt.threadId !== null && attempt.threadId !== threadId) {
            fail('CODEX_CLASSIFICATION_RECONCILIATION_CONFLICT', 'reconciliation thread 与已绑定身份冲突');
          }
          if (attempt.reconciliation !== null
            && hashJson(attempt.reconciliation) !== hashJson(proof)) {
            fail('CODEX_CLASSIFICATION_RECONCILIATION_CONFLICT', 'thread reconciliation 证据冲突');
          }
          attempt.reconciliation = proof;
        });
      },
      async isThreadBound(threadId) {
        const fixed = safeText(threadId, 'threadId', 512);
        const state = await inspect();
        return state.attempts.some((attempt) => attempt.threadId === fixed);
      },
      async recordTurnStarted(record) {
        return update((attempt) => {
          assertMutable(attempt);
          if (!isRecord(record) || !sameIdentity(record.attemptIdentity, identity)) {
            fail('CODEX_CLASSIFICATION_ATTEMPT_SCOPE_MISMATCH', 'turn started identity 不匹配');
          }
          requireBoundThread(attempt, record.threadId);
          const turnId = safeText(record.turnId, 'turnId', 512);
          if (attempt.invocationRegisteredAt === null) {
            fail('CODEX_CLASSIFICATION_INVOCATION_REQUIRED', 'turn_started 前必须持久化 invocation_registered');
          }
          if (attempt.turnOutcome !== null) {
            if (attempt.turnOutcome === 'started' && attempt.turnId === turnId) return;
            fail('CODEX_CLASSIFICATION_TURN_OUTCOME_CONFLICT', 'turn started/rejected/uncertain 必须互斥');
          }
          attempt.turnOutcome = 'started';
          attempt.turnId = turnId;
          attempt.turnDetails = { startedAt: timestamp(now) };
        });
      },
      async recordTurnStartFailure(record) {
        return update((attempt) => {
          assertMutable(attempt);
          if (!isRecord(record) || !sameIdentity(record.attemptIdentity, identity)) {
            fail('CODEX_CLASSIFICATION_ATTEMPT_SCOPE_MISMATCH', 'turn rejection identity 不匹配');
          }
          requireBoundThread(attempt, record.threadId);
          if (attempt.invocationRegisteredAt === null) {
            fail('CODEX_CLASSIFICATION_INVOCATION_REQUIRED', 'turn rejection 前缺少 invocation_registered');
          }
          const details = {
            failureCode: nullableSafeText(record.failureCode, 'failureCode', 256),
            requestId: record.requestId ?? null,
            rejectedAt: timestamp(now)
          };
          if (attempt.turnOutcome !== null) {
            if (attempt.turnOutcome === 'rejected'
              && hashJson({ ...attempt.turnDetails, rejectedAt: 0 })
                === hashJson({ ...details, rejectedAt: 0 })) return;
            fail('CODEX_CLASSIFICATION_TURN_OUTCOME_CONFLICT', 'turn started/rejected/uncertain 必须互斥');
          }
          attempt.turnOutcome = 'rejected';
          attempt.turnDetails = details;
        });
      },
      async recordTurnStartUncertain(record) {
        return update((attempt) => {
          assertMutable(attempt);
          if (!isRecord(record) || !sameIdentity(record.attemptIdentity, identity)) {
            fail('CODEX_CLASSIFICATION_ATTEMPT_SCOPE_MISMATCH', 'turn uncertain identity 不匹配');
          }
          requireBoundThread(attempt, record.threadId);
          if (attempt.invocationRegisteredAt === null) {
            fail('CODEX_CLASSIFICATION_INVOCATION_REQUIRED', 'turn uncertain 前缺少 invocation_registered');
          }
          const lifecycleState = safeText(record.lifecycleState, 'lifecycleState', 256);
          const failureCode = nullableSafeText(record.failureCode ?? null, 'failureCode', 256);
          const requestId = record.requestId ?? null;
          if (!(requestId === null || (Number.isSafeInteger(requestId) && requestId >= 0)
            || (typeof requestId === 'string' && safeText(requestId, 'requestId', 512)))) {
            fail('CODEX_CLASSIFICATION_TURN_EVIDENCE_INVALID', 'turn uncertain requestId 无效');
          }
          const runtimeGeneration = record.runtimeGeneration ?? null;
          if (!(runtimeGeneration === null || runtimeGeneration === identity.runtimeGeneration)) {
            fail('CODEX_CLASSIFICATION_ATTEMPT_SCOPE_MISMATCH', 'turn uncertain runtimeGeneration 不匹配');
          }
          const connectionEpoch = record.connectionEpoch ?? null;
          if (!(connectionEpoch === null
            || (Number.isSafeInteger(connectionEpoch) && connectionEpoch >= 0)
            || (typeof connectionEpoch === 'string'
              && safeText(connectionEpoch, 'connectionEpoch', 512)))) {
            fail('CODEX_CLASSIFICATION_TURN_EVIDENCE_INVALID', 'turn uncertain connectionEpoch 无效');
          }
          const details = clone({
            lifecycleState,
            failureCode,
            requestId,
            runtimeGeneration,
            connectionEpoch,
            uncertainAt: timestamp(now)
          });
          const turnId = record.turnId === undefined
            ? null : nullableSafeText(record.turnId, 'turnId', 512);
          if (attempt.turnOutcome !== null) {
            if (attempt.turnOutcome === 'uncertain' && attempt.turnId === turnId
              && hashJson({ ...attempt.turnDetails, uncertainAt: 0 })
                === hashJson({ ...details, uncertainAt: 0 })) return;
            fail('CODEX_CLASSIFICATION_TURN_OUTCOME_CONFLICT', 'turn started/rejected/uncertain 必须互斥');
          }
          attempt.turnOutcome = 'uncertain';
          attempt.turnId = turnId;
          attempt.turnDetails = details;
        });
      },
      async recordThreadPreparationFailure(record) {
        return update((attempt) => {
          assertMutable(attempt);
          requireBoundThread(attempt, record.threadId);
          const proof = clone(record);
          if (attempt.preparationFailure !== null
            && hashJson(attempt.preparationFailure) !== hashJson(proof)) {
            fail('CODEX_CLASSIFICATION_PREPARATION_FAILURE_CONFLICT', 'thread preparation failure 证据冲突');
          }
          attempt.preparationFailure = proof;
        });
      },
      async recordThreadArchived(record) {
        return update((attempt) => {
          if (attempt.settlement === null) {
            fail('CODEX_CLASSIFICATION_SETTLEMENT_PROOF_REQUIRED', 'settlement 落库前不得标记线程已归档');
          }
          requireBoundThread(attempt, record.threadId);
          if (attempt.threadArchivedAt === null) attempt.threadArchivedAt = timestamp(now);
        });
      },
      async recordThreadCleanupFailure(record) {
        return update((attempt) => {
          if (attempt.settlement === null) {
            fail('CODEX_CLASSIFICATION_SETTLEMENT_PROOF_REQUIRED', 'settlement 落库前不得记录终态清理');
          }
          requireBoundThread(attempt, record.threadId);
          attempt.cleanupFailure = clone(record.cleanupErrors);
        });
      }
    });
  };

  const settleAttempt = async (record = {}) => mutate(async (state) => {
    const identity = normalizeIdentity(record.attemptIdentity);
    const attempt = requireAttempt(state, identity);
    const outcome = record.outcome;
    if (!SETTLEMENT_OUTCOMES.has(outcome)) {
      throw new TypeError('classification settlement outcome is invalid');
    }
    const unit = exactUnit(record.unit, identity);
    if (record.retryIndex !== identity.retryIndex) {
      fail('CODEX_CLASSIFICATION_ATTEMPT_SCOPE_MISMATCH', 'settlement retryIndex 不匹配');
    }
    const suppliedThreadId = record.threadId === null
      ? null : safeText(record.threadId, 'threadId', 512);
    const suppliedTurnId = record.turnId === null
      ? null : safeText(record.turnId, 'turnId', 512);
    // Deterministic preparation failures currently surface their thread only
    // inside lifecycle diagnostics.  A null caller field may therefore be
    // completed from this authoritative claim record, but a non-null caller
    // field can never replace the bound identity.
    const threadId = outcome === 'classification_failed' && suppliedThreadId === null
      ? attempt.threadId
      : suppliedThreadId;
    const turnId = outcome === 'classification_failed' && suppliedTurnId === null
      ? attempt.turnId
      : suppliedTurnId;
    if (attempt.threadId !== threadId || attempt.turnId !== turnId) {
      fail('CODEX_CLASSIFICATION_SETTLEMENT_IDENTITY_MISMATCH', 'settlement thread/turn identity 不匹配');
    }
    if (attempt.turnOutcome === 'uncertain') {
      fail('CODEX_CLASSIFICATION_TURN_OUTCOME_UNCERTAIN', 'turn/start 结果不确定时不得退休 claim 或释放容量');
    }
    if (attempt.settlement !== null
      && (attempt.settlement.outcome !== outcome
        || attempt.settlement.threadId !== threadId
        || attempt.settlement.turnId !== turnId
        || hashJson(attempt.settlement.unit) !== hashJson(unit)
        || attempt.settlement.retryIndex !== record.retryIndex)) {
      fail('CODEX_CLASSIFICATION_SETTLEMENT_CONFLICT', 'classification settlement 不可变终态冲突');
    }
    let businessProof;
    if (outcome === 'completed') {
      if (attempt.turnOutcome !== 'started' || threadId === null || turnId === null
        || record.businessCommitted !== true
        || !Object.hasOwn(record, 'result') || !Object.hasOwn(record, 'evidence')) {
        fail('CODEX_CLASSIFICATION_COMPLETION_PROOF_REQUIRED', '分类成功 settlement 缺少已启动 turn 与保存结果证据');
      }
      businessProof = {
        version: 1,
        outcome,
        identity,
        threadId,
        turnId,
        unit,
        retryIndex: record.retryIndex,
        evidence: clone(record.evidence),
        result: clone(record.result)
      };
    } else {
      if (!Object.hasOwn(record, 'error')
        || (record.error === null
          || !['object', 'function'].includes(typeof record.error))) {
        fail('CODEX_CLASSIFICATION_FAILURE_PROOF_REQUIRED', '分类失败 settlement 缺少确定性错误证据');
      }
      businessProof = {
        version: 1,
        outcome,
        identity,
        threadId,
        turnId,
        unit,
        retryIndex: record.retryIndex,
        lifecycleOutcome: attempt.turnOutcome,
        errorCode: typeof record.error?.code === 'string' ? record.error.code : null
      };
    }
    const businessProofSha256 = hashJson(businessProof);
    if (attempt.settlement !== null) {
      if (attempt.settlement.outcome !== outcome
        || attempt.settlement.threadId !== threadId
        || attempt.settlement.turnId !== turnId
        || hashJson(attempt.settlement.unit) !== hashJson(unit)
        || attempt.settlement.retryIndex !== record.retryIndex
        || attempt.settlement.businessProofSha256 !== businessProofSha256) {
        fail('CODEX_CLASSIFICATION_SETTLEMENT_CONFLICT', 'classification settlement 不可变终态冲突');
      }
      return cloneFrozen({
        businessCommitted: attempt.settlement.businessCommitted,
        capacityReleased: attempt.settlement.capacityReleased,
        businessProofSha256: attempt.settlement.businessProofSha256
      });
    }
    const settledAt = timestamp(now);
    attempt.settlement = {
      outcome,
      threadId,
      turnId,
      unit,
      retryIndex: record.retryIndex,
      businessProofSha256,
      businessCommitted: true,
      capacityReleased: true,
      settledAt
    };
    attempt.updatedAt = settledAt;
    state.activeClaimIds = state.activeClaimIds.filter((claimId) => claimId !== identity.claimId);
    return cloneFrozen({
      businessCommitted: attempt.settlement.businessCommitted,
      capacityReleased: attempt.settlement.capacityReleased,
      businessProofSha256: attempt.settlement.businessProofSha256
    });
  }).then(async (provisional) => {
    // Never construct the runner-facing proof from caller constants.  Reopen
    // the atomically installed document and derive the proof from that exact
    // immutable settlement record.
    const state = await inspect();
    const identity = normalizeIdentity(record.attemptIdentity);
    const attempt = requireAttempt(state, identity);
    if (attempt.settlement === null
      || attempt.settlement.businessCommitted !== true
      || attempt.settlement.capacityReleased !== true
      || attempt.settlement.businessProofSha256 !== provisional.businessProofSha256
      || state.activeClaimIds.includes(identity.claimId)) {
      fail('CODEX_CLASSIFICATION_SETTLEMENT_PROOF_REQUIRED', '持久化 settlement 无法证明业务终态与容量释放');
    }
    return cloneFrozen({
      businessCommitted: attempt.settlement.businessCommitted,
      capacityReleased: attempt.settlement.capacityReleased,
      businessProofSha256: attempt.settlement.businessProofSha256
    });
  });

  return Object.freeze({
    initialize,
    attemptIdentityFactory,
    attemptLedgerFactory,
    settleAttempt,
    readSnapshot: inspect,
    stateFile,
    capacityLimit: MAX_ACTIVE_ATTEMPTS
  });
}

export const PROMPT_BRANCH_CLASSIFICATION_ATTEMPT_CAPACITY = MAX_ACTIVE_ATTEMPTS;
