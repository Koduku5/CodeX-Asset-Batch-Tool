import { lstat, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { fail, screenplayPipelinePaths } from './contracts.mjs';
import { episodeOperationIdIsValid } from './episode-extraction-contracts.mjs';
import { exactKeys } from './first-merge-contracts.mjs';

const SHA256 = /^[a-f0-9]{64}$/u;
const BLOCK_ID = /^block-[0-9]{3,}$/u;
const MAX_BYTES = 64 * 1024;

const statePath = (projectRoot, blockId) => join(
  screenplayPipelinePaths(projectRoot).coreferenceMergeBlocks,
  `${blockId}-attempts.json`
);

const validate = (value, blockId) => {
  const legacy = exactKeys(value, [
    'attempts', 'blockId', 'inputFingerprint', 'lastErrorCode', 'operationId',
    'protocolVersion', 'status'
  ]) && value.protocolVersion === 1;
  const current = exactKeys(value, [
    'attempts', 'blockId', 'inputFingerprint', 'lastErrorCode', 'lastErrorMessage', 'operationId',
    'protocolVersion', 'status'
  ]) && value.protocolVersion === 2;
  if ((!legacy && !current)
    || value.blockId !== blockId
    || !BLOCK_ID.test(value.blockId ?? '')
    || !episodeOperationIdIsValid(value.operationId)
    || !SHA256.test(value.inputFingerprint ?? '')
    || !Number.isInteger(value.attempts)
    || value.attempts < 1
    || value.attempts > 3
    || !['retrying', 'blocked'].includes(value.status)
    || (value.status === 'blocked') !== (value.attempts === 3)
    || typeof value.lastErrorCode !== 'string'
    || value.lastErrorCode.length < 1
    || value.lastErrorCode.length > 128
    || (current && (typeof value.lastErrorMessage !== 'string'
      || value.lastErrorMessage.length < 1 || value.lastErrorMessage.length > 512))) {
    fail('MERGE_ATTEMPT_STATE_INVALID', 'merge attempt 持久状态无效');
  }
  return legacy
    ? { ...structuredClone(value), protocolVersion: 2, lastErrorMessage: '历史运行未保留具体失败说明' }
    : structuredClone(value);
};

export const readMergeAttemptState = async (projectRoot, blockId) => {
  const target = statePath(projectRoot, blockId);
  try {
    const info = await lstat(target);
    if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > MAX_BYTES) {
      fail('MERGE_ATTEMPT_STATE_INVALID', 'merge attempt 状态不是有界普通文件');
    }
    return validate(JSON.parse(await readFile(target, 'utf8')), blockId);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    if (error?.code === 'MERGE_ATTEMPT_STATE_INVALID') throw error;
    fail('MERGE_ATTEMPT_STATE_INVALID', 'merge attempt 状态无法读取', error);
  }
};

export const readMergeAttemptStates = async (projectRoot, blocks) => Promise.all(
  blocks.map(({ blockId }) => readMergeAttemptState(projectRoot, blockId))
);

export const mergeAttemptMatchesBindings = (state, bindings) => bindings
  .filter(Boolean)
  .some((binding) => state.operationId === binding.operationId
    && state.inputFingerprint === binding.inputFingerprint);

export const recordMergeAttemptFailure = async (
  projectRoot,
  { blockId, operationId, inputFingerprint, errorCode, errorMessage, previousBinding = null }
) => {
  const existing = await readMergeAttemptState(projectRoot, blockId);
  if (existing !== null
    && !mergeAttemptMatchesBindings(existing, [
      { operationId, inputFingerprint }, previousBinding
    ])) {
    fail('MERGE_OPERATION_CONFLICT', '归并块 retry 状态已绑定其他 operation');
  }
  if (existing?.status === 'blocked') return existing;
  const attempts = (existing?.attempts ?? 0) + 1;
  const state = {
    protocolVersion: 2,
    blockId,
    operationId,
    inputFingerprint,
    attempts,
    status: attempts === 3 ? 'blocked' : 'retrying',
    lastErrorCode: String(errorCode ?? 'MERGE_AGENT_FAILURE').slice(0, 128),
    lastErrorMessage: String(errorMessage ?? '归并 Agent 未提供具体失败说明')
      .replace(/[\r\n\t]+/gu, ' ').slice(0, 512)
  };
  await writeJsonFileAtomic(statePath(projectRoot, blockId), state);
  return validate(state, blockId);
};

export const clearMergeAttemptState = async (projectRoot, blockId) => {
  await rm(statePath(projectRoot, blockId), { force: true });
};
