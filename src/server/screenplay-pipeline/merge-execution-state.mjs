import { lstat, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { fail, screenplayPipelinePaths } from './contracts.mjs';
import { jsonSha256 } from './episode-candidate-schema.mjs';
import { sameJson } from './first-merge-contracts.mjs';

const MAX_BYTES = 64 * 1024 * 1024;
const STAGES = new Set(['claimed', 'turn_started', 'turn_returned', 'reduced']);
const EXECUTION_ID = /^execution-[a-f0-9]{32}$/u;
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
const targetFor = (projectRoot, blockId) => join(
  screenplayPipelinePaths(projectRoot).coreferenceMergeBlocks,
  `${blockId}-execution.json`
);

const validate = (value, binding) => {
  if (!exactKeys(value, [
    'attempt', 'blockId', 'inputFingerprint', 'operationId', 'protocolVersion',
    'reduction', 'response', 'runFence', 'stage', ...(Object.hasOwn(value ?? {}, 'candidateRebindings') ? ['candidateRebindings'] : [])
  ])
    || value.protocolVersion !== 1
    || value.blockId !== binding.blockId
    || value.operationId !== binding.operationId
    || value.inputFingerprint !== binding.inputFingerprint
    || !sameJson(value.runFence, binding.runFence)
    || !exactKeys(value.runFence, ['executionId', 'fenceEpoch', 'runId'])
    || typeof value.runFence?.runId !== 'string' || !value.runFence.runId
    || !EXECUTION_ID.test(value.runFence?.executionId ?? '')
    || !Number.isSafeInteger(value.runFence?.fenceEpoch) || value.runFence.fenceEpoch < 1
    || !Number.isSafeInteger(value.attempt) || value.attempt < 1
    || !STAGES.has(value.stage)
    || (Object.hasOwn(value, 'candidateRebindings') && (!Array.isArray(value.candidateRebindings)
      || !value.candidateRebindings.length || value.candidateRebindings.some(proof =>
        proof.operationId !== value.operationId || !sameJson(proof.runFence, value.runFence)
        || !/^[a-f0-9]{64}$/u.test(proof.previousInputFingerprint ?? '')
        || !/^[a-f0-9]{64}$/u.test(proof.nextInputFingerprint ?? ''))
      || value.candidateRebindings.at(-1).nextInputFingerprint !== value.inputFingerprint))
    || (['claimed', 'turn_started'].includes(value.stage)
      && (value.response !== null || value.reduction !== null))
    || (value.stage === 'turn_returned' && (value.response === null || value.reduction !== null))
    || (value.stage === 'reduced' && (value.response === null
      || !exactKeys(value.reduction, ['groups', 'operationHash'])
      || typeof value.reduction.operationHash !== 'string'
      || !Array.isArray(value.reduction.groups)))) {
    fail('MERGE_EXECUTION_STATE_INVALID', 'merge claim/turn/reducer 持久状态无效');
  }
  return structuredClone(value);
};

const readRawState = async (projectRoot, blockId) => {
  const target = targetFor(projectRoot, blockId);
  try {
    const info = await lstat(target);
    if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > MAX_BYTES) {
      fail('MERGE_EXECUTION_STATE_INVALID', 'merge execution 状态不是有界普通文件');
    }
    return JSON.parse(await readFile(target, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    if (error?.code === 'MERGE_EXECUTION_STATE_INVALID') throw error;
    fail('MERGE_EXECUTION_STATE_INVALID', 'merge execution 状态无法读取', error);
  }
};

export const readMergeExecutionState = async (projectRoot, binding) => {
  const value = await readRawState(projectRoot, binding.blockId);
  return value === null ? null : validate(value, binding);
};

export const readMergeExecutionSnapshot = async (projectRoot, blockId) => {
  const value = await readRawState(projectRoot, blockId);
  return value === null ? null : validate(value, {
    blockId,
    operationId: value?.operationId,
    inputFingerprint: value?.inputFingerprint,
    runFence: value?.runFence
  });
};

const write = async (projectRoot, binding, value) => {
  const state = validate(value, binding);
  if (Buffer.byteLength(JSON.stringify(state), 'utf8') > MAX_BYTES) {
    fail('MERGE_EXECUTION_STATE_INVALID', 'merge execution 状态超过持久上限');
  }
  await writeJsonFileAtomic(targetFor(projectRoot, binding.blockId), state);
  return state;
};

export const recordMergeClaim = async (projectRoot, binding, attempt) => {
  const existing = await readMergeExecutionState(projectRoot, binding);
  if (existing !== null) return existing;
  return write(projectRoot, binding, {
    protocolVersion: 1,
    ...binding,
    attempt,
    stage: 'claimed',
    response: null,
    reduction: null
  });
};

export const recordMergeTurnResult = (projectRoot, binding, state, response) => write(
  projectRoot,
  binding,
  { ...state, stage: 'turn_returned', response: structuredClone(response), reduction: null }
);

export const recordMergeTurnStart = (projectRoot, binding, state) => write(
  projectRoot,
  binding,
  { ...state, stage: 'turn_started', response: null, reduction: null }
);

export const recordMergeCandidateRevisionResult = async (projectRoot, previousBinding, nextBinding, state, response, proof) => {
  const previous = validate(state, previousBinding);
  if (previous.stage !== 'turn_started' || previousBinding.operationId !== nextBinding.operationId
    || !sameJson(previousBinding.runFence, nextBinding.runFence)
    || proof.previousInputFingerprint !== previousBinding.inputFingerprint
    || proof.nextInputFingerprint !== nextBinding.inputFingerprint) {
    fail('MERGE_EXECUTION_STATE_INVALID', '仅允许经来源修订证明的当前消解结果更新候选收据');
  }
  return write(projectRoot, nextBinding, { ...previous, ...nextBinding, stage: 'turn_returned',
    response: structuredClone(response), reduction: null,
    candidateRebindings: [...(previous.candidateRebindings ?? []), structuredClone(proof)] });
};

// Caller holds the project merge claim and has reconciled every journaled dispatch.
export const resumeReconciledMatching = async (projectRoot, expected) => {
  const current = await readMergeExecutionSnapshot(projectRoot, expected.blockId);
  if (!sameJson(current, expected) || current?.stage !== 'turn_started') {
    fail('MERGE_EXECUTION_STATE_INVALID', '消解恢复期间执行记录已变化');
  }
  return write(projectRoot, expected, { ...current, stage: 'claimed' });
};

export const recordMergeReduction = (projectRoot, binding, state, reduction) => write(
  projectRoot,
  binding,
  {
    ...state,
    stage: 'reduced',
    reduction: {
      operationHash: reduction.operationHash,
      groups: structuredClone(reduction.groups)
    }
  }
);

const assertContinuedExecution = (
  previousBinding, nextBinding, previous, allowedStages, message
) => {
  if (!allowedStages.includes(previous.stage)
    || previousBinding.blockId !== nextBinding.blockId
    || previousBinding.runFence.runId !== nextBinding.runFence.runId
    || previousBinding.runFence.fenceEpoch >= nextBinding.runFence.fenceEpoch) {
    fail('MERGE_EXECUTION_STATE_INVALID', message);
  }
};

export const rebindUnsubmittedMergeClaim = async (
  projectRoot, previousBinding, nextBinding, previousState
) => {
  const previous = validate(previousState, previousBinding);
  assertContinuedExecution(
    previousBinding,
    nextBinding,
    previous,
    ['claimed'],
    '只有同一 run 且证明未提交 Agent 的旧 epoch claim 可被 Continue 重绑'
  );
  return write(projectRoot, nextBinding, {
    protocolVersion: 1,
    ...nextBinding,
    attempt: previous.attempt,
    stage: 'claimed',
    response: null,
    reduction: null
  });
};

export const adoptMergeReduction = async (
  projectRoot, previousBinding, nextBinding, previousState
) => {
  const previous = validate(previousState, previousBinding);
  assertContinuedExecution(
    previousBinding,
    nextBinding,
    previous,
    ['reduced'],
    '只有同一 run 的旧 epoch 可信 reducer 收据可被 Continue 接续'
  );
  return write(projectRoot, nextBinding, {
    protocolVersion: 1,
    ...nextBinding,
    attempt: previous.attempt,
    stage: 'reduced',
    response: structuredClone(previous.response),
    reduction: {
      groups: structuredClone(previous.reduction.groups),
      operationHash: jsonSha256({
        type: 'continued_merge_reduction',
        previous: {
          operationId: previous.operationId,
          inputFingerprint: previous.inputFingerprint,
          runFence: previous.runFence,
          operationHash: previous.reduction.operationHash
        },
        next: {
          operationId: nextBinding.operationId,
          inputFingerprint: nextBinding.inputFingerprint,
          runFence: nextBinding.runFence
        }
      })
    }
  });
};

export const clearMergeExecutionState = async (projectRoot, blockId) => {
  await rm(targetFor(projectRoot, blockId), { force: true });
};
