import { randomUUID } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  acquirePipelineLock,
  classifyTransientPipelineLockOwner,
  readPipelineLock,
  releasePipelineLockIfPresent,
  releasePipelineLock
} from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { fail, screenplayPipelinePaths } from './contracts.mjs';
import { jsonSha256 } from './episode-candidate-schema.mjs';
import { episodeOperationIdIsValid } from './episode-extraction-contracts.mjs';
import { sameJson } from './first-merge-contracts.mjs';

const EXECUTION_ID = /^execution-[a-f0-9]{32}$/u;
const CALL_KINDS = new Set(['episode', 'merge']);
const LIFECYCLES = new Set(['running', 'pausing', 'paused', 'cancel_requested']);
const MAX_CONTROL_ATTEMPTS = 1000;
const MAX_RUN_STATE_BYTES = 1024 * 1024;
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
const publicCallFrom = ({ leaseToken: _leaseToken, ...call }) => structuredClone(call);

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
  blocks: blocks.map(({ blockId, members, rules }) => ({ blockId, members, rules }))
});

const validateState = (value, document, blocks) => {
  const expectedPlanFingerprint = planFingerprint(document, blocks);
  if (!exactKeys(value, [
    'activeCalls', 'lifecycle', 'operations', 'planFingerprint', 'protocolVersion',
    'revision', 'runFence', 'runId', 'sourceFingerprint'
  ])
    || value.protocolVersion !== 1
    || value.sourceFingerprint !== document.sourceFingerprint
    || value.planFingerprint !== expectedPlanFingerprint
    || !runFenceIsValid(value.runFence)
    || value.runId !== value.runFence.runId
    || !LIFECYCLES.has(value.lifecycle)
    || !Number.isSafeInteger(value.revision) || value.revision < 1
    || !Array.isArray(value.activeCalls)
    || !Array.isArray(value.operations)) {
    fail('SCREENPLAY_RUN_STATE_INVALID', '剧本 run 持久 authority 无效');
  }
  const admissionIds = new Set();
  for (const call of value.activeCalls) {
    if (!exactKeys(call, [
      'admissionId', 'key', 'kind', 'leaseToken', 'operationId', 'runFence'
    ])
      || typeof call.admissionId !== 'string' || admissionIds.has(call.admissionId)
      || !CALL_KINDS.has(call.kind)
      || typeof call.key !== 'string' || !call.key
      || !episodeOperationIdIsValid(call.operationId)
      || typeof call.leaseToken !== 'string' || !call.leaseToken
      || !runFenceIsValid(call.runFence, value.runId)
      || call.runFence.fenceEpoch > value.runFence.fenceEpoch) {
      fail('SCREENPLAY_RUN_STATE_INVALID', '剧本 run 活动调用 authority 无效');
    }
    admissionIds.add(call.admissionId);
  }
  if ((value.lifecycle === 'paused') !== (value.activeCalls.length === 0
    && value.operations.at(-1)?.action === 'pause')) {
    fail('SCREENPLAY_RUN_STATE_INVALID', '剧本 run paused 状态与活动调用不一致');
  }
  const operationIds = new Set();
  for (const operation of value.operations) {
    if (!exactKeys(operation, ['action', 'operationId', 'result', 'revision'])
      || !episodeOperationIdIsValid(operation.operationId)
      || operationIds.has(operation.operationId)
      || !['pause', 'continue', 'cancel'].includes(operation.action)
      || !Number.isSafeInteger(operation.revision) || operation.revision < 1
      || operation.revision > value.revision
      || !exactKeys(operation.result, ['activeCalls', 'lifecycle', 'runFence'])
      || !LIFECYCLES.has(operation.result.lifecycle)
      || !runFenceIsValid(operation.result.runFence, value.runId)
      || operation.result.runFence.fenceEpoch > value.runFence.fenceEpoch
      || !Array.isArray(operation.result.activeCalls)
      || operation.result.activeCalls.some((call) => !exactKeys(call, [
        'admissionId', 'key', 'kind', 'operationId', 'runFence'
      ])
        || typeof call.admissionId !== 'string'
        || !CALL_KINDS.has(call.kind)
        || typeof call.key !== 'string' || !call.key
        || !episodeOperationIdIsValid(call.operationId)
        || !runFenceIsValid(call.runFence, value.runId)
        || call.runFence.fenceEpoch > operation.result.runFence.fenceEpoch)
      || (operation.action === 'pause'
        && !['pausing', 'paused'].includes(operation.result.lifecycle))
      || (operation.action === 'continue' && operation.result.lifecycle !== 'running')
      || (operation.action === 'cancel' && operation.result.lifecycle !== 'cancel_requested')) {
      fail('SCREENPLAY_RUN_STATE_INVALID', '剧本 run operation ledger 无效');
    }
    operationIds.add(operation.operationId);
  }
  return structuredClone(value);
};

const readState = async (projectRoot, document, blocks) => {
  const target = screenplayPipelinePaths(projectRoot).screenplayRunState;
  try {
    const info = await lstat(target);
    if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > MAX_RUN_STATE_BYTES) {
      fail('SCREENPLAY_RUN_STATE_INVALID', '剧本 run authority 不是有界普通文件');
    }
    return validateState(JSON.parse(await readFile(target, 'utf8')), document, blocks);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    if (error?.code === 'SCREENPLAY_RUN_STATE_INVALID') throw error;
    fail('SCREENPLAY_RUN_STATE_INVALID', '剧本 run 持久 authority 无法读取', error);
  }
};

const withControlLock = async (projectRoot, operation) => {
  const lockPath = screenplayPipelinePaths(projectRoot).screenplayRunControlLock;
  let lock = null;
  for (let attempt = 0; attempt < MAX_CONTROL_ATTEMPTS; attempt += 1) {
    try {
      lock = await acquirePipelineLock(lockPath, {
        kind: 'screenplay_run_control',
        key: 'authority',
        leaseMode: 'transient'
      }, { checkTransaction: false, recoverStale: attempt % 100 === 0 });
      break;
    } catch (error) {
      if (error?.code !== 'PIPELINE_LOCKED') throw error;
      await wait(10);
    }
  }
  if (lock === null) fail('SCREENPLAY_RUN_CONTROL_BUSY', '剧本 run authority 正忙');
  try {
    return await operation();
  } finally {
    await releasePipelineLock(lockPath, { token: lock.token });
  }
};

const writeState = async (projectRoot, state, document, blocks) => {
  const validated = validateState(state, document, blocks);
  if (Buffer.byteLength(JSON.stringify(validated), 'utf8') > MAX_RUN_STATE_BYTES) {
    fail('SCREENPLAY_RUN_STATE_INVALID', '剧本 run authority 超过持久上限');
  }
  await writeJsonFileAtomic(screenplayPipelinePaths(projectRoot).screenplayRunState, validated);
  return validated;
};

const initialState = (document, blocks) => {
  const runFence = structuredClone(blocks[0].runFence);
  return {
    protocolVersion: 1,
    runId: runFence.runId,
    sourceFingerprint: document.sourceFingerprint,
    planFingerprint: planFingerprint(document, blocks),
    lifecycle: 'running',
    runFence,
    revision: 1,
    activeCalls: [],
    operations: []
  };
};

const callLeasePath = (projectRoot, admissionId) => join(
  screenplayPipelinePaths(projectRoot).screenplayRunCallLocks,
  `${admissionId}.json`
);

const controlResultFrom = (state, operation) => Object.freeze({
  runId: state.runId,
  sourceFingerprint: state.sourceFingerprint,
  planFingerprint: state.planFingerprint,
  lifecycle: operation.result.lifecycle,
  runFence: structuredClone(operation.result.runFence),
  revision: operation.revision,
  activeCalls: structuredClone(operation.result.activeCalls)
});

export const ensureScreenplayRun = async (projectRoot, document, blocks) => withControlLock(
  projectRoot,
  async () => {
    const existing = await readState(projectRoot, document, blocks);
    if (existing !== null) return existing;
    return writeState(projectRoot, initialState(document, blocks), document, blocks);
  }
);

export const readScreenplayRun = async (projectRoot, document, blocks) => {
  const state = await readState(projectRoot, document, blocks);
  if (state === null) fail('SCREENPLAY_RUN_STATE_INVALID', '冻结计划缺少持久 run authority');
  return state;
};

const applyControlTransition = (
  projectRoot, document, blocks, { operationId, action, transition }
) => withControlLock(projectRoot, async () => {
  if (!episodeOperationIdIsValid(operationId)) fail('INVALID_OPERATION_ID', 'operationId 格式无效');
  const state = await readState(projectRoot, document, blocks);
  if (state === null) fail('SCREENPLAY_RUN_STATE_INVALID', '冻结计划缺少持久 run authority');
  const replay = state.operations.find((operation) => operation.operationId === operationId);
  if (replay) {
    if (replay.action !== action) fail('SCREENPLAY_RUN_OPERATION_CONFLICT', 'operationId 已用于其他 run 命令');
    return controlResultFrom(state, replay);
  }
  transition(state);
  state.revision += 1;
  const recorded = {
    action,
    operationId,
    revision: state.revision,
    result: {
      lifecycle: state.lifecycle,
      runFence: structuredClone(state.runFence),
      activeCalls: state.activeCalls.map(publicCallFrom)
    }
  };
  state.operations.push(recorded);
  await writeState(projectRoot, state, document, blocks);
  return controlResultFrom(state, recorded);
});

export const pauseScreenplayRun = async (
  projectRoot, document, blocks, operationId
) => applyControlTransition(projectRoot, document, blocks, {
  operationId,
  action: 'pause',
  transition: (state) => {
    if (state.lifecycle !== 'running') {
      fail('SCREENPLAY_RUN_OPERATION_CONFLICT', '当前 run 不能接受新的 pause operation');
    }
    state.lifecycle = state.activeCalls.length === 0 ? 'paused' : 'pausing';
  }
});

export const assertScreenplayRunWritable = async (projectRoot, document, blocks) => {
  const state = await readScreenplayRun(projectRoot, document, blocks);
  if (state.lifecycle !== 'running') fail('SCREENPLAY_RUN_PAUSED', '暂停收尾期间禁止写命令');
  return state;
};

export const continueScreenplayRun = async (
  projectRoot, document, blocks, operationId
) => applyControlTransition(projectRoot, document, blocks, {
  operationId,
  action: 'continue',
  transition: (state) => {
    if (state.lifecycle !== 'paused') {
      fail('SCREENPLAY_RUN_NOT_PAUSED', '只有活动调用全部终态后的 paused run 才能 Continue');
    }
    state.lifecycle = 'running';
    state.runFence = {
      runId: state.runId,
      executionId: `execution-${randomUUID().replaceAll('-', '')}`,
      fenceEpoch: state.runFence.fenceEpoch + 1
    };
  }
});

export const requestScreenplayCancel = async (
  projectRoot, document, blocks, operationId
) => applyControlTransition(projectRoot, document, blocks, {
  operationId,
  action: 'cancel',
  transition: (state) => {
    if (!['pausing', 'paused'].includes(state.lifecycle)) {
      fail('SCREENPLAY_CANCEL_UPGRADE_NOT_ALLOWED', 'Ticket 11 只允许从暂停收尾升级 cancel');
    }
    state.lifecycle = 'cancel_requested';
  }
});

export const admitScreenplayCall = async (
  projectRoot, document, blocks, { kind, key, operationId }
) => {
  if (!CALL_KINDS.has(kind) || typeof key !== 'string' || !key
    || !episodeOperationIdIsValid(operationId)) {
    fail('SCREENPLAY_RUN_ADMISSION_INVALID', '剧本 run admission 身份无效');
  }
  for (let attempt = 0; attempt < MAX_CONTROL_ATTEMPTS; attempt += 1) {
    const admitted = await withControlLock(projectRoot, async () => {
      const state = await readState(projectRoot, document, blocks);
      if (state === null) fail('SCREENPLAY_RUN_STATE_INVALID', '冻结计划缺少持久 run authority');
      if (state.lifecycle !== 'running') fail('SCREENPLAY_RUN_PAUSED', '剧本 run 已停止接收新工作');
      const conflict = state.activeCalls.find((call) => call.kind === kind && call.key === key);
      if (conflict) {
        if (kind === 'episode') {
          fail('EPISODE_EXTRACTION_OPERATION_CONFLICT', '该剧集正在执行不同 operation 的候选提取');
        }
        return null;
      }
      const admission = {
        admissionId: randomUUID(),
        kind,
        key,
        operationId,
        runFence: structuredClone(state.runFence),
        leaseToken: null
      };
      const lease = await acquirePipelineLock(callLeasePath(projectRoot, admission.admissionId), {
        kind: `screenplay_${kind}_admission`,
        key,
        operationId,
        executionId: state.runFence.executionId,
        fenceEpoch: state.runFence.fenceEpoch,
        runId: state.runId,
        leaseMode: 'transient'
      }, { checkTransaction: false, recoverStale: false });
      admission.leaseToken = lease.token;
      state.revision += 1;
      state.activeCalls.push(admission);
      try {
        await writeState(projectRoot, state, document, blocks);
      } catch (error) {
        await releasePipelineLock(callLeasePath(projectRoot, admission.admissionId), {
          token: lease.token
        });
        throw error;
      }
      return structuredClone(admission);
    });
    if (admitted !== null) return admitted;
    await wait(10);
  }
  fail('MERGE_BUSY', '项目已有活动 merge owner');
};

export const assertScreenplayCallActive = async (
  projectRoot, document, blocks, admission, { newWork = false } = {}
) => withControlLock(projectRoot, async () => {
  const state = await readState(projectRoot, document, blocks);
  const active = state?.activeCalls.find(({ admissionId }) => admissionId === admission.admissionId);
  if (!active || !sameJson(active, admission)) {
    fail('SCREENPLAY_RUN_FENCE_RETIRED', '调用不再持有精确 run admission');
  }
  if (newWork && state.lifecycle !== 'running') {
    fail('SCREENPLAY_RUN_PAUSED', 'Pause 后禁止创建新 attempt');
  }
  return state;
});

export const withScreenplayNewWork = (
  projectRoot, document, blocks, admission, operation
) => withControlLock(projectRoot, async () => {
  const state = await readState(projectRoot, document, blocks);
  const active = state?.activeCalls.find(({ admissionId }) => admissionId === admission.admissionId);
  if (!active || !sameJson(active, admission)) {
    fail('SCREENPLAY_RUN_FENCE_RETIRED', '调用不再持有精确 run admission');
  }
  if (state.lifecycle !== 'running') {
    fail('SCREENPLAY_RUN_PAUSED', 'Pause 后禁止创建新 attempt');
  }
  return operation();
});

export const settleScreenplayCall = async (
  projectRoot, document, blocks, admission
) => withControlLock(projectRoot, async () => {
  const state = await readState(projectRoot, document, blocks);
  const index = state?.activeCalls.findIndex(({ admissionId }) => admissionId === admission.admissionId) ?? -1;
  if (index < 0 || !sameJson(state.activeCalls[index], admission)) {
    fail('SCREENPLAY_RUN_FENCE_RETIRED', '不能结算不再活动的 run admission');
  }
  state.activeCalls.splice(index, 1);
  state.revision += 1;
  if (state.lifecycle === 'pausing' && state.activeCalls.length === 0) state.lifecycle = 'paused';
  const written = await writeState(projectRoot, state, document, blocks);
  await releasePipelineLockIfPresent(callLeasePath(projectRoot, admission.admissionId), {
    token: admission.leaseToken
  });
  return written;
});

export const recoverDeadScreenplayCalls = async (
  projectRoot, document, blocks
) => withControlLock(projectRoot, async () => {
  const state = await readState(projectRoot, document, blocks);
  if (state === null) fail('SCREENPLAY_RUN_STATE_INVALID', '冻结计划缺少持久 run authority');
  const retained = [];
  for (const call of state.activeCalls) {
    const leasePath = callLeasePath(projectRoot, call.admissionId);
    const lease = await readPipelineLock(leasePath);
    const owner = lease === null ? 'missing' : await classifyTransientPipelineLockOwner(lease);
    if (['alive', 'unknown'].includes(owner)) {
      retained.push(call);
      continue;
    }
    if (lease !== null) {
      await releasePipelineLockIfPresent(leasePath, { token: call.leaseToken });
    }
  }
  if (retained.length === state.activeCalls.length) return state;
  state.activeCalls = retained;
  state.revision += 1;
  if (state.lifecycle === 'pausing' && retained.length === 0) state.lifecycle = 'paused';
  return writeState(projectRoot, state, document, blocks);
});

export const publicScreenplayRun = (state) => Object.freeze({
  runId: state.runId,
  sourceFingerprint: state.sourceFingerprint,
  planFingerprint: state.planFingerprint,
  lifecycle: state.lifecycle,
  runFence: structuredClone(state.runFence),
  revision: state.revision,
  activeCalls: state.activeCalls.map(publicCallFrom)
});
