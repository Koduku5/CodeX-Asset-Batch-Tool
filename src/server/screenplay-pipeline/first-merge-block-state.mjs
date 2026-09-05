import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { publishJsonExclusive } from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import { fail, screenplayPipelinePaths } from './contracts.mjs';
import { jsonSha256 } from './episode-candidate-schema.mjs';
import { exactKeys, mergeBindingFrom, sameJson } from './first-merge-contracts.mjs';

export const FIRST_MERGE_BLOCK_ID = 'block-001';
export const MERGE_BLOCK_SIZE = 6;
export const FIRST_MERGE_RULE_VERSION = 'screenplay-first-block-merge-v1';
export const FIRST_MERGE_RULE_FINGERPRINT = createHash('sha256')
  .update(JSON.stringify({
    version: FIRST_MERGE_RULE_VERSION,
    blockSize: 6,
    categories: ['characters', 'extras', 'scenes', 'props', 'creatures'],
    candidateConservation: 'exactly-once',
    references: 'known-same-category',
    identityAuthority: 'host'
  }), 'utf8')
  .digest('hex');

export const SEASON_MERGE_RULE_VERSION = 'screenplay-parallel-entity-visual-v2';
export const SEASON_MERGE_RULE_FINGERPRINT = jsonSha256({
  version: SEASON_MERGE_RULE_VERSION, barrier: 'all-episodes', matching: 'parallel-related-candidates',
  evidence: 'verified-quotes', identity: 'agent-only', visual: 'separate-from-entity',
  actorClassification: 'provisional-individual-only-v1'
});

const blockIdFor = (blockIndex) => `block-${String(blockIndex).padStart(3, '0')}`;

const statePath = (projectRoot, blockId = FIRST_MERGE_BLOCK_ID) => join(
  screenplayPipelinePaths(projectRoot).coreferenceMergeBlocks,
  `${blockId}.json`
);

const validExecutionId = (value) => /^execution-[a-f0-9]{32}$/u.test(value ?? '');

const validateState = (value, document, blockIndex = 1) => {
  const expectedBlockId = blockIdFor(blockIndex);
  const offset = (blockIndex - 1) * MERGE_BLOCK_SIZE;
  const modern = value?.protocolVersion === 2;
  const expectedMembers = document.episodes
    .slice(modern ? 0 : offset, modern ? undefined : offset + MERGE_BLOCK_SIZE)
    .map(({ episodeIndex }) => episodeIndex);
  if (!exactKeys(value, [
    'blockId', 'members', 'predecessor', 'protocolVersion', 'rules', 'runFence',
    'sourceFingerprint'
  ])
    || ![1, 2].includes(value.protocolVersion) || (modern && blockIndex !== 1)
    || value.blockId !== expectedBlockId
    || value.sourceFingerprint !== document.sourceFingerprint
    || JSON.stringify(value.members) !== JSON.stringify(expectedMembers)
    || value.predecessor !== null
    || !exactKeys(value.runFence, ['executionId', 'fenceEpoch', 'runId'])
    || value.runFence.runId !== `screenplay-run-${document.sourceFingerprint.slice(0, 16)}`
    || !validExecutionId(value.runFence.executionId)
    || value.runFence.fenceEpoch !== 1
    || !exactKeys(value.rules, ['fingerprint', 'version'])
    || value.rules.version !== (modern ? SEASON_MERGE_RULE_VERSION : FIRST_MERGE_RULE_VERSION)
    || value.rules.fingerprint !== (modern ? SEASON_MERGE_RULE_FINGERPRINT : FIRST_MERGE_RULE_FINGERPRINT)) {
    fail('MERGE_BLOCK_STATE_INVALID', '首个归并块冻结状态无效');
  }
  return structuredClone(value);
};

const makeState = (document, blockIndex, runFence, protocolVersion = 2) => {
  const offset = (blockIndex - 1) * MERGE_BLOCK_SIZE;
  return ({
  protocolVersion,
  blockId: blockIdFor(blockIndex),
  sourceFingerprint: document.sourceFingerprint,
  members: document.episodes
    .slice(protocolVersion === 1 ? offset : 0, protocolVersion === 1 ? offset + MERGE_BLOCK_SIZE : undefined)
    .map(({ episodeIndex }) => episodeIndex),
  predecessor: null,
  runFence: runFence ?? {
    runId: `screenplay-run-${document.sourceFingerprint.slice(0, 16)}`,
    executionId: `execution-${randomUUID().replaceAll('-', '')}`,
    fenceEpoch: 1
  },
  rules: {
    version: protocolVersion === 1 ? FIRST_MERGE_RULE_VERSION : SEASON_MERGE_RULE_VERSION,
    fingerprint: protocolVersion === 1 ? FIRST_MERGE_RULE_FINGERPRINT : SEASON_MERGE_RULE_FINGERPRINT
  }
  });
};

const readMergeBlock = async (projectRoot, document, blockIndex) => {
  const blockId = blockIdFor(blockIndex);
  try {
    return validateState(
      JSON.parse(await readFile(statePath(projectRoot, blockId), 'utf8')),
      document,
      blockIndex
    );
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    if (error?.code === 'MERGE_BLOCK_STATE_INVALID') throw error;
    fail('MERGE_BLOCK_STATE_INVALID', `归并块 ${blockId} 冻结状态无法读取`, error);
  }
};

export const readFirstMergeBlock = async (projectRoot, document) => {
  return readMergeBlock(projectRoot, document, 1);
};

const ensureMergeBlock = async (projectRoot, document, blockIndex, runFence, protocolVersion) => {
  const existing = await readMergeBlock(projectRoot, document, blockIndex);
  if (existing !== null) return existing;
  const candidate = makeState(document, blockIndex, runFence, protocolVersion);
  try {
    await publishJsonExclusive(statePath(projectRoot, candidate.blockId), candidate);
    return structuredClone(candidate);
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    return readMergeBlock(projectRoot, document, blockIndex);
  }
};

const mergeBlockCount = (document) => Math.ceil(document.episodes.length / MERGE_BLOCK_SIZE);

export const readMergeBlocks = async (projectRoot, document) => {
  const blocks = [];
  let runFence = null;
  for (let blockIndex = 1; blockIndex <= mergeBlockCount(document); blockIndex += 1) {
    const block = await readMergeBlock(projectRoot, document, blockIndex);
    if (block === null) return null;
    if (runFence !== null && !sameJson(block.runFence, runFence)) {
      fail('MERGE_BLOCK_STATE_INVALID', '固定归并计划的 run fence 不一致');
    }
    runFence = block.runFence;
    blocks.push(block);
    if (block.protocolVersion === 2) break;
  }
  return blocks;
};

export const ensureMergeBlocks = async (projectRoot, document, { protocolVersion = 2 } = {}) => {
  const blocks = [];
  let runFence = null;
  for (let blockIndex = 1; blockIndex <= mergeBlockCount(document); blockIndex += 1) {
    const block = await ensureMergeBlock(projectRoot, document, blockIndex, runFence, protocolVersion);
    protocolVersion = block.protocolVersion;
    if (runFence !== null && !sameJson(block.runFence, runFence)) {
      fail('MERGE_BLOCK_STATE_INVALID', '固定归并计划的 run fence 不一致');
    }
    runFence = block.runFence;
    blocks.push(block);
    if (block.protocolVersion === 2) break;
  }
  return blocks;
};

export const ensureFirstMergeBlock = async (projectRoot, document) => (
  (await ensureMergeBlocks(projectRoot, document, { protocolVersion: 1 }))[0]
);

export const mergeBlockStatus = (
  state,
  {
    episodeStates = [], candidateResults = [], partition = null,
    predecessorBlockId = null, predecessorPartition = null, attemptState = null,
    executionState = null
  } = {}
) => {
  if (partition !== null) {
    const binding = mergeBindingFrom(partition);
    return Object.freeze({
      blockId: binding.blockId,
      members: binding.members,
      failedMembers: binding.failedMembers,
      predecessor: binding.predecessor,
      ...(predecessorBlockId === null ? {} : { predecessorBlockId }),
      runFence: binding.runFence,
      rules: binding.rules,
      candidateReceiptHashes: binding.candidateReceiptHashes,
      partitionRevision: partition.revisionId,
      partitionHash: partition.partitionHash,
      ...(partition.checkpointType === 'noop' ? { noOp: true } : {}),
      status: 'committed'
    });
  }
  const stateByEpisode = new Map(episodeStates.map((item) => [item.episodeIndex, item]));
  const resultByEpisode = new Map(candidateResults.map((item) => [item.episodeIndex, item]));
  const failedMembers = state.members.filter((episodeIndex) => (
    stateByEpisode.get(episodeIndex)?.status === 'failed_confirmed'
  ));
  const candidateReceiptHashes = state.members.flatMap((episodeIndex) => {
    const result = resultByEpisode.get(episodeIndex);
    return stateByEpisode.get(episodeIndex)?.status === 'succeeded' && result
      ? [{ episodeIndex, receiptHash: jsonSha256(result) }]
      : [];
  });
  const memberStatuses = state.members.map((episodeIndex) => stateByEpisode.get(episodeIndex)?.status);
  const hasMissingSuccessfulReceipt = state.members.some((episodeIndex) => (
    stateByEpisode.get(episodeIndex)?.status === 'succeeded' && !resultByEpisode.has(episodeIndex)
  ));
  const memberStatus = failedMembers.length === state.members.length
    ? 'waiting_noop_checkpoint'
    : memberStatuses.some((value) => value === 'cancelled')
    ? 'not_mergeable'
    : memberStatuses.some((value) => value === 'waiting_user_disposition')
      ? 'waiting_user_disposition'
      : hasMissingSuccessfulReceipt
        ? 'candidate_receipt_invalid'
        : memberStatuses.every((value) => ['succeeded', 'failed_confirmed'].includes(value))
          ? 'ready'
          : 'collecting_members';
  const readinessStatus = predecessorBlockId !== null
    && predecessorPartition === null
    && ['ready', 'waiting_noop_checkpoint'].includes(memberStatus)
    ? 'waiting_predecessor'
    : memberStatus;
  const status = executionState !== null
    ? 'recovering'
    : attemptState?.status === 'blocked'
      ? 'blocked'
    : attemptState?.status === 'retrying'
      ? 'retrying'
      : readinessStatus;
  const predecessor = predecessorPartition === null ? null : {
    revisionId: predecessorPartition.revisionId,
    partitionHash: predecessorPartition.partitionHash
  };
  return Object.freeze({
    blockId: state.blockId,
    members: [...state.members],
    failedMembers,
    predecessor,
    ...(predecessorBlockId === null ? {} : { predecessorBlockId }),
    runFence: structuredClone(state.runFence),
    rules: structuredClone(state.rules),
    candidateReceiptHashes,
    partitionRevision: null,
    partitionHash: null,
    ...(attemptState === null ? {} : {
      mergeAttempts: attemptState.attempts,
      lastErrorCode: attemptState.lastErrorCode,
      lastErrorMessage: attemptState.lastErrorMessage
    }),
    ...(executionState === null ? {} : {
      mergeExecution: {
        operationId: executionState.operationId,
        attempt: executionState.attempt,
        stage: executionState.stage,
        runFence: structuredClone(executionState.runFence)
      }
    }),
    status
  });
};

// Ticket 08 compatibility: callers may keep the original first-block name.
export const firstMergeBlockStatus = mergeBlockStatus;
