import { lstat, mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { fail, screenplayPipelinePaths } from './contracts.mjs';
import { episodeOperationIdIsValid } from './episode-extraction-contracts.mjs';
import { exactKeys } from './first-merge-contracts.mjs';
import { jsonSha256 } from './episode-candidate-schema.mjs';
import { assertSafeTargetChain } from '../software-workspace/path-safety.mjs';
import { publishJsonExclusive } from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';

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
  const latest = exactKeys(value, ['attempts', 'blockId', 'inputFingerprint', 'lastErrorCode', 'lastErrorMessage',
    'operationId', 'protocolVersion', 'status', 'failureLimit', 'exhausted', 'retryRequests']) && value.protocolVersion === 3;
  const limit = latest ? value.failureLimit : 3;
  if ((!legacy && !current && !latest)
    || value.blockId !== blockId
    || !BLOCK_ID.test(value.blockId ?? '')
    || !episodeOperationIdIsValid(value.operationId)
    || !SHA256.test(value.inputFingerprint ?? '')
    || !Number.isInteger(value.attempts)
    || value.attempts < 1
    || !Number.isSafeInteger(limit) || limit < 1 || value.attempts > limit
    || !['retrying', 'blocked'].includes(value.status)
    || (value.status === 'blocked') !== (value.attempts === limit || latest && value.exhausted)
    || (latest && (typeof value.exhausted !== 'boolean' || !Array.isArray(value.retryRequests)
      || value.retryRequests.some(id => !episodeOperationIdIsValid(id))))
    || typeof value.lastErrorCode !== 'string'
    || value.lastErrorCode.length < 1
    || value.lastErrorCode.length > 128
    || ((current || latest) && (typeof value.lastErrorMessage !== 'string'
      || value.lastErrorMessage.length < 1 || value.lastErrorMessage.length > 512))) {
    fail('MERGE_ATTEMPT_STATE_INVALID', 'merge attempt 持久状态无效');
  }
  return legacy
    ? { ...structuredClone(value), protocolVersion: 2, lastErrorMessage: '历史运行未保留具体失败说明' }
    : structuredClone(value);
};

const readAttemptFile = async (target, blockId) => {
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

export const readMergeAttemptState = (projectRoot, blockId) => readAttemptFile(statePath(projectRoot, blockId), blockId);

export const mergeAttemptCanRetry = (state) => state?.status === 'blocked';

const retryArchivePath = (projectRoot, { blockId, operationId, expectedAttemptHash }) => {
  if (!BLOCK_ID.test(blockId ?? '') || !episodeOperationIdIsValid(operationId) || !SHA256.test(expectedAttemptHash ?? '')) {
    fail('MERGE_RETRY_REQUEST_INVALID', '归并重试请求缺少有效块号、操作编号或失败版本');
  }
  return join(dirname(statePath(projectRoot, blockId)), 'retry-history', `${jsonSha256(operationId)}.json`);
};

export const readMergeRetryArchive = async (projectRoot, request) => {
  const target = retryArchivePath(projectRoot, request);
  await assertSafeTargetChain(projectRoot, target, '归并重试历史');
  const attempt = await readAttemptFile(target, request.blockId);
  if (attempt === null) return null;
  if (!mergeAttemptCanRetry(attempt) || jsonSha256(attempt) !== request.expectedAttemptHash) {
    fail('MERGE_RETRY_SOURCE_CHANGED', '该重试请求已绑定另一份失败记录');
  }
  return { replayed: true, attempt };
};

// Caller owns both locks. Publish history first, then grant exactly five attempts.
// The operation ID makes recovery after either write idempotent.
export const archiveBlockedMergeAttempt = async (projectRoot, request) => {
  const target = retryArchivePath(projectRoot, request);
  const replay = await readMergeRetryArchive(projectRoot, request);
  const source = statePath(projectRoot, request.blockId);
  await assertSafeTargetChain(projectRoot, source, '归并失败记录');
  const attempt = await readMergeAttemptState(projectRoot, request.blockId);
  if (replay && (attempt === null || jsonSha256(attempt) !== request.expectedAttemptHash)) return replay;
  if (attempt === null || jsonSha256(attempt) !== request.expectedAttemptHash) {
    fail('MERGE_RETRY_SOURCE_CHANGED', '归并失败记录已变化，请刷新后重新确认');
  }
  if (!mergeAttemptCanRetry(attempt)) fail('MERGE_RETRY_NOT_ALLOWED', '当前归并状态不能通过语义重试恢复');
  await mkdir(dirname(target), { recursive: true });
  await assertSafeTargetChain(projectRoot, target, '归并重试历史');
  if (!replay) await publishJsonExclusive(target, attempt);
  await writeJsonFileAtomic(source, { ...attempt, protocolVersion: 3,
    failureLimit: attempt.attempts + 5, exhausted: false, status: 'retrying',
    retryRequests: [...(attempt.retryRequests ?? []), request.operationId] });
  return { replayed: Boolean(replay), attempt };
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
  { blockId, operationId, inputFingerprint, errorCode, errorMessage, previousBinding = null, exhausted = false }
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
  const failureLimit = existing?.failureLimit ?? 6;
  const state = {
    protocolVersion: 3,
    blockId,
    operationId,
    inputFingerprint,
    attempts,
    failureLimit, exhausted, retryRequests: existing?.retryRequests ?? [],
    status: exhausted || attempts >= failureLimit ? 'blocked' : 'retrying',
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
