import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { lstat, readFile, mkdir } from 'node:fs/promises';
import {
  acquirePipelineLock,
  releasePipelineLockIfPresent
} from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { fail, screenplayPipelinePaths } from './contracts.mjs';
import { jsonSha256 } from './episode-candidate-schema.mjs';
import { episodeOperationIdIsValid } from './episode-extraction-contracts.mjs';
import { sameJson } from './first-merge-contracts.mjs';
import { createScreenplayRunControlLockExecutor } from './run-control-lock.mjs';

const EXECUTION_ID = /^execution-[a-f0-9]{32}$/u;
export const ADMISSION_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
export const CALL_KINDS = new Set([
  'episode', 'merge', 'review', 'world', 'production_notes_stage', 'production_note', 'importance', 'excel'
]);
const LIFECYCLES = new Set(['running', 'pausing', 'paused', 'completed', 'cancelled']);
const SHA256 = /^[a-f0-9]{64}$/u;
export const MAX_CONTROL_ATTEMPTS = 1000;
const MAX_RUN_STATE_BYTES = 1024 * 1024;
export const MAX_TURNS_PER_CALL = 256;
export const waitForControlRetry = (milliseconds = 10) => new Promise(
  (resolve) => setTimeout(resolve, milliseconds)
);
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
export const publicCallFrom = ({ leaseToken: _leaseToken, ...call }) => structuredClone(call);
export const turnIdentityIsValid = (value) => exactKeys(value, ['threadId', 'turnId'])
  && [value.threadId, value.turnId].every((id) => (
    typeof id === 'string' && id.length > 0 && id.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(id)
  ));
export const interruptionIsValid = (value) => {
  if (['dispatch_prevented', 'dispatch_outcome_unknown'].includes(value?.status)) {
    return exactKeys(value, ['status', 'threadId', 'turnId']) && value.turnId === null
      && (value.threadId === null || typeof value.threadId === 'string' && value.threadId.length > 0 && value.threadId.length <= 512);
  }
  if (value?.status === 'interrupt_requested_before_identity') {
    return exactKeys(value, ['status', 'threadId', 'turnId'])
      && value.threadId === null && value.turnId === null;
  }
  if (['interrupt_requested', 'outcome_unknown'].includes(value?.status)) {
    return exactKeys(value, ['status', 'threadId', 'turnId'])
      && turnIdentityIsValid({ threadId: value.threadId, turnId: value.turnId });
  }
  return value?.status === 'terminal_reconciled'
    && exactKeys(value, ['status', 'threadId', 'turnId', 'turnStatus'])
    && turnIdentityIsValid({ threadId: value.threadId, turnId: value.turnId })
    && ['completed', 'interrupted', 'failed'].includes(value.turnStatus);
};
const exactInterruptionKey = ({ status, threadId, turnId }) => (
  threadId === null ? null : `${threadId}\0${turnId}`
);
const nonTerminalInterruptionStrength = ({ status }) => (
  status === 'outcome_unknown' ? 2 : 1
);
const mergeExactInterruption = (current, candidate) => {
  if (sameJson(current, candidate)) return current;
  if (['terminal_reconciled', 'dispatch_prevented'].includes(current.status)) {
    if (candidate.status === 'terminal_reconciled'
      && current.turnStatus !== candidate.turnStatus) {
      fail(
        'SCREENPLAY_RUN_INTERRUPTION_CONFLICT',
        '同一精确 turn 存在冲突的 Cancel 终态证据'
      );
    }
    return current;
  }
  if (['terminal_reconciled', 'dispatch_prevented'].includes(candidate.status)) return structuredClone(candidate);
  return nonTerminalInterruptionStrength(candidate) > nonTerminalInterruptionStrength(current)
    ? structuredClone(candidate)
    : current;
};
export const mergeCancelInterruptions = (current, candidates) => {
  const merged = [];
  const exactIndexes = new Map();
  let beforeIdentityCount = 0;
  for (const result of current) {
    const key = exactInterruptionKey(result);
    if (key === null) {
      beforeIdentityCount += 1;
      merged.push(structuredClone(result));
      continue;
    }
    const existingIndex = exactIndexes.get(key);
    if (existingIndex === undefined) {
      exactIndexes.set(key, merged.length);
      merged.push(structuredClone(result));
    } else {
      merged[existingIndex] = mergeExactInterruption(merged[existingIndex], result);
    }
  }
  let candidateBeforeIdentityCount = 0;
  for (const result of candidates) {
    const key = exactInterruptionKey(result);
    if (key === null) {
      candidateBeforeIdentityCount += 1;
      if (candidateBeforeIdentityCount > beforeIdentityCount) {
        merged.push(structuredClone(result));
      }
      continue;
    }
    const existingIndex = exactIndexes.get(key);
    if (existingIndex === undefined) {
      exactIndexes.set(key, merged.length);
      merged.push(structuredClone(result));
    } else {
      merged[existingIndex] = mergeExactInterruption(merged[existingIndex], result);
    }
  }
  return merged.filter(result => !(result.status === 'dispatch_outcome_unknown' && result.threadId !== null
    && candidates.some(candidate => candidate.threadId === result.threadId && candidate.status === 'terminal_reconciled')
    && candidates.filter(candidate => candidate.threadId === result.threadId).every(candidate => candidate.status === 'terminal_reconciled')));
};
export const completionIsValid = (value) => exactKeys(value, [
  'assetCount', 'formalAssetsSha256', 'workbookSha256', 'worldOverviewSha256'
])
  && Number.isSafeInteger(value.assetCount)
  && value.assetCount >= 0
  && [
    value.formalAssetsSha256,
    value.workbookSha256,
    value.worldOverviewSha256
  ].every((fingerprint) => SHA256.test(fingerprint ?? ''));

const callIsValid = (call, runId, { privateLease = true } = {}) => exactKeys(call, [
  'admissionId', 'key', 'kind', ...(privateLease ? ['leaseToken'] : []),
  'operationId', 'runFence', 'turns'
])
  && ADMISSION_ID.test(call.admissionId ?? '')
  && CALL_KINDS.has(call.kind)
  && typeof call.key === 'string' && call.key
  && episodeOperationIdIsValid(call.operationId)
  && (!privateLease || (typeof call.leaseToken === 'string' && call.leaseToken))
  && runFenceIsValid(call.runFence, runId)
  && Array.isArray(call.turns)
  && call.turns.length <= MAX_TURNS_PER_CALL
  && call.turns.every(turnIdentityIsValid)
  && new Set(call.turns.map(({ threadId, turnId }) => `${threadId}\0${turnId}`)).size
    === call.turns.length;

const completionIntentIsValid = (value, runId) => exactKeys(value, [
  'admission', 'completion', 'operationId'
])
  && episodeOperationIdIsValid(value.operationId)
  && completionIsValid(value.completion)
  && callIsValid(value.admission, runId)
  && value.admission.kind === 'excel';

const completionRepairResultIsValid = (value) => exactKeys(value, [
  'activeCalls', 'completion', 'lifecycle', 'previousCompletion', 'runFence', 'status'
])
  && value.lifecycle === 'completed'
  && ['prepared', 'committed'].includes(value.status)
  && Array.isArray(value.activeCalls)
  && value.activeCalls.length === 0
  && completionIsValid(value.previousCompletion)
  && completionIsValid(value.completion);

const runFenceIsValid = (value, runId = null) => value
  && exactKeys(value, ['executionId', 'fenceEpoch', 'runId'])
  && value.runId === (runId ?? value.runId)
  && typeof value.runId === 'string'
  && value.runId.length > 0
  && EXECUTION_ID.test(value.executionId ?? '')
  && Number.isSafeInteger(value.fenceEpoch)
  && value.fenceEpoch >= 1;

const planFingerprint = (document, blocks) => jsonSha256({
  sourceFingerprint: document.sourceFingerprint,
  blocks: (blocks ?? []).map(({ blockId, members, rules }) => ({ blockId, members, rules }))
});

const normalizeLegacyCall = (call) => {
  const privateKeys = ['admissionId', 'key', 'kind', 'leaseToken', 'operationId', 'runFence'];
  const publicKeys = ['admissionId', 'key', 'kind', 'operationId', 'runFence'];
  if (exactKeys(call, privateKeys) || exactKeys(call, publicKeys)) {
    return { ...call, turns: [] };
  }
  return structuredClone(call);
};

const normalizeLegacyOperation = (operation) => {
  if (!operation || typeof operation !== 'object' || Array.isArray(operation)) {
    return structuredClone(operation);
  }
  const result = operation.result;
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return structuredClone(operation);
  }
  return {
    ...structuredClone(operation),
    result: {
      ...structuredClone(result),
      ...(Array.isArray(result.activeCalls) ? {
        activeCalls: result.activeCalls.map(normalizeLegacyCall)
      } : {}),
      ...(Array.isArray(result.retiredCalls) ? {
        retiredCalls: result.retiredCalls.map(normalizeLegacyCall)
      } : {})
    }
  };
};

const normalizeLegacyState = (value) => {
  const baseKeys = [
    'activeCalls', 'lifecycle', 'operations', 'planFingerprint', 'protocolVersion',
    'revision', 'runFence', 'runId', 'sourceFingerprint'
  ];
  const hasLegacyTopLevel = exactKeys(value, baseKeys);
  const hasCompletion = exactKeys(value, [...baseKeys, 'completion']);
  const hasCurrentTopLevel = exactKeys(value, [
    ...baseKeys, 'completion', 'completionIntent'
  ]);
  if (!hasLegacyTopLevel && !hasCompletion && !hasCurrentTopLevel) return value;

  const normalized = {
    ...structuredClone(value),
    completion: hasLegacyTopLevel ? null : structuredClone(value.completion),
    completionIntent: hasCurrentTopLevel ? structuredClone(value.completionIntent) : null,
    activeCalls: Array.isArray(value.activeCalls)
      ? value.activeCalls.map(normalizeLegacyCall)
      : structuredClone(value.activeCalls),
    operations: Array.isArray(value.operations)
      ? value.operations.map(normalizeLegacyOperation)
      : structuredClone(value.operations)
  };
  if (normalized.completionIntent?.admission !== undefined) {
    normalized.completionIntent.admission = normalizeLegacyCall(
      normalized.completionIntent.admission
    );
  }

  if (normalized.lifecycle === 'cancel_requested') {
    const cancelOperations = normalized.operations.filter(({ action, result } = {}) => (
      action === 'cancel' && result?.lifecycle === 'cancel_requested'
    ));
    if (cancelOperations.length !== 1) return normalized;
    const [cancelOperation] = cancelOperations;
    const retiredCalls = Array.isArray(cancelOperation.result.activeCalls)
      ? cancelOperation.result.activeCalls.map(normalizeLegacyCall)
      : cancelOperation.result.activeCalls;
    normalized.lifecycle = 'cancelled';
    normalized.activeCalls = [];
    cancelOperation.result = {
      lifecycle: 'cancelled',
      runFence: structuredClone(cancelOperation.result.runFence),
      activeCalls: [],
      retiredCalls,
      interruptions: []
    };
  }
  return normalized;
};

const validateState = (value, document, blocks) => {
  const expectedPlanFingerprint = planFingerprint(document, blocks);
  if (!exactKeys(value, [
    'activeCalls', 'completion', 'completionIntent', 'lifecycle', 'operations',
    'planFingerprint', 'protocolVersion', 'revision', 'runFence', 'runId', 'sourceFingerprint'
  ])
    || value.protocolVersion !== 1
    || value.sourceFingerprint !== document.sourceFingerprint
    || value.planFingerprint !== expectedPlanFingerprint
    || !runFenceIsValid(value.runFence)
    || value.runId !== value.runFence.runId
    || !LIFECYCLES.has(value.lifecycle)
    || !(value.completion === null || completionIsValid(value.completion))
    || !(value.completionIntent === null
      || completionIntentIsValid(value.completionIntent, value.runId))
    || !Number.isSafeInteger(value.revision) || value.revision < 1
    || !Array.isArray(value.activeCalls)
    || !Array.isArray(value.operations)) {
    fail('SCREENPLAY_RUN_STATE_INVALID', '剧本 run 持久 authority 无效');
  }
  const admissionIds = new Set();
  for (const call of value.activeCalls) {
    if (!callIsValid(call, value.runId)
      || admissionIds.has(call.admissionId)
      || call.runFence.fenceEpoch > value.runFence.fenceEpoch) {
      fail('SCREENPLAY_RUN_STATE_INVALID', '剧本 run 活动调用 authority 无效');
    }
    admissionIds.add(call.admissionId);
  }
  if ((value.lifecycle === 'paused') !== (value.activeCalls.length === 0
    && value.operations.at(-1)?.action === 'pause')) {
    fail('SCREENPLAY_RUN_STATE_INVALID', '剧本 run paused 状态与活动调用不一致');
  }
  if ((value.lifecycle === 'completed') !== (value.activeCalls.length === 0
    && value.completion !== null && value.completionIntent === null
    && ['complete', 'repair'].includes(value.operations.at(-1)?.action))
    || (value.lifecycle !== 'completed' && value.completion !== null)
    || (value.completionIntent !== null && (value.lifecycle !== 'running'
      || value.completion !== null
      || value.operations.some(({ operationId }) => (
        operationId === value.completionIntent.operationId
      ))
      || value.activeCalls.some((call) => !sameJson(
        call, value.completionIntent.admission
      ))))) {
    fail('SCREENPLAY_RUN_STATE_INVALID', '剧本 run completed 状态与 Excel 交付凭证不一致');
  }
  const operationIds = new Set();
  for (const operation of value.operations) {
    const isCancel = operation?.action === 'cancel';
    const isComplete = operation?.action === 'complete';
    const isRepair = operation?.action === 'repair';
    const isRestart = operation?.action === 'restart';
    const cancelResultKeysValid = !isCancel
      || exactKeys(operation.result, ['activeCalls', 'interruptions', 'lifecycle', 'retiredCalls', 'runFence'])
      || exactKeys(operation.result, ['activeCalls', 'lifecycle', 'retiredCalls', 'runFence']);
    const completeResultKeysValid = !isComplete
      || exactKeys(operation.result, ['activeCalls', 'completion', 'lifecycle', 'runFence']);
    const repairResultValid = !isRepair || completionRepairResultIsValid(operation.result);
    if (!exactKeys(operation, ['action', 'operationId', 'result', 'revision'])
      || !episodeOperationIdIsValid(operation.operationId)
      || operationIds.has(operation.operationId)
      || !['pause', 'continue', 'complete', 'cancel', 'repair', 'restart'].includes(operation.action)
      || !Number.isSafeInteger(operation.revision) || operation.revision < 1
      || operation.revision > value.revision
      || !cancelResultKeysValid
      || !completeResultKeysValid
      || !repairResultValid
      || (!isCancel && !isComplete && !isRepair
        && !exactKeys(operation.result, ['activeCalls', 'lifecycle', 'runFence']))
      || !LIFECYCLES.has(operation.result.lifecycle)
      || !runFenceIsValid(operation.result.runFence, value.runId)
      || operation.result.runFence.fenceEpoch > value.runFence.fenceEpoch
      || !Array.isArray(operation.result.activeCalls)
      || operation.result.activeCalls.some((call) => !callIsValid(
        call, value.runId, { privateLease: false }
      )
        || call.runFence.fenceEpoch > operation.result.runFence.fenceEpoch)
      || (isCancel && (!Array.isArray(operation.result.retiredCalls)
        || operation.result.retiredCalls.some((call) => !callIsValid(
          call, value.runId, { privateLease: false }
        ))
        || (operation.result.interruptions !== undefined
          && (!Array.isArray(operation.result.interruptions)
            || operation.result.interruptions.some((result) => !interruptionIsValid(result))))))
      || (operation.action === 'pause'
        && !['pausing', 'paused'].includes(operation.result.lifecycle))
      || (operation.action === 'continue' && operation.result.lifecycle !== 'running')
      || (operation.action === 'complete'
        && (operation.result.lifecycle !== 'completed'
          || !completionIsValid(operation.result.completion)))
      || (operation.action === 'cancel' && operation.result.lifecycle !== 'cancelled')
      || (isRestart && operation.result.lifecycle !== 'running')) {
      fail('SCREENPLAY_RUN_STATE_INVALID', '剧本 run operation ledger 无效');
    }
    operationIds.add(operation.operationId);
  }
  const preparedRepairs = value.operations.filter(({ action, result }) => (
    action === 'repair' && result.status === 'prepared'
  ));
  const lastOperation = value.operations.at(-1);
  if (preparedRepairs.length > 1
    || (preparedRepairs.length === 1 && preparedRepairs[0] !== lastOperation)
    || (lastOperation?.action === 'repair'
      && (lastOperation.result.status === 'prepared'
        ? !sameJson(value.completion, lastOperation.result.previousCompletion)
        : !sameJson(value.completion, lastOperation.result.completion)))) {
    fail('SCREENPLAY_RUN_STATE_INVALID', '剧本 run 的 Excel 终态修复凭证不一致');
  }
  return structuredClone(value);
};

export const readState = async (projectRoot, document, blocks) => {
  const target = screenplayPipelinePaths(projectRoot).screenplayRunState;
  try {
    const info = await lstat(target);
    if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > MAX_RUN_STATE_BYTES) {
      fail('SCREENPLAY_RUN_STATE_INVALID', '剧本 run authority 不是有界普通文件');
    }
    return validateState(
      normalizeLegacyState(JSON.parse(await readFile(target, 'utf8'))),
      document,
      blocks
    );
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    if (error?.code === 'SCREENPLAY_RUN_STATE_INVALID') throw error;
    fail('SCREENPLAY_RUN_STATE_INVALID', '剧本 run 持久 authority 无法读取', error);
  }
};

const executeRunControlLocked = createScreenplayRunControlLockExecutor({
  acquireLock: acquirePipelineLock,
  releaseLock: releasePipelineLockIfPresent,
  waitForRetry: waitForControlRetry,
  maxAttempts: MAX_CONTROL_ATTEMPTS
});

export const withControlLock = (projectRoot, operation) => executeRunControlLocked(
  screenplayPipelinePaths(projectRoot).screenplayRunControlLock,
  operation
);

export const writeState = async (projectRoot, state, document, blocks) => {
  const validated = validateState(state, document, blocks);
  if (Buffer.byteLength(JSON.stringify(validated), 'utf8') > MAX_RUN_STATE_BYTES) {
    fail('SCREENPLAY_RUN_STATE_INVALID', '剧本 run authority 超过持久上限');
  }
  await mkdir(dirname(screenplayPipelinePaths(projectRoot).screenplayRunState), { recursive: true });
  await writeJsonFileAtomic(screenplayPipelinePaths(projectRoot).screenplayRunState, validated);
  return validated;
};

export const initialState = (document, blocks) => {
  const runFence = { runId: `screenplay-run-${document.sourceFingerprint.slice(0, 16)}`,
    executionId: `execution-${randomUUID().replaceAll('-', '')}`, fenceEpoch: 1 };
  return {
    protocolVersion: 1,
    runId: runFence.runId,
    sourceFingerprint: document.sourceFingerprint,
    planFingerprint: planFingerprint(document, blocks),
    lifecycle: 'running',
    completion: null,
    completionIntent: null,
    runFence,
    revision: 1,
    activeCalls: [],
    operations: []
  };
};
