import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { publishJsonExclusive } from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import { fail, screenplayPipelinePaths } from './contracts.mjs';
import { jsonSha256 } from './episode-candidate-schema.mjs';
import { exactKeys, mergeBindingFrom } from './first-merge-contracts.mjs';

export const FIRST_MERGE_BLOCK_ID = 'block-001';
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

const statePath = (projectRoot) => join(
  screenplayPipelinePaths(projectRoot).coreferenceMergeBlocks,
  `${FIRST_MERGE_BLOCK_ID}.json`
);

const validExecutionId = (value) => /^execution-[a-f0-9]{32}$/u.test(value ?? '');

const validateState = (value, document) => {
  const expectedMembers = document.episodes.slice(0, 6).map(({ episodeIndex }) => episodeIndex);
  if (!exactKeys(value, [
    'blockId', 'members', 'predecessor', 'protocolVersion', 'rules', 'runFence',
    'sourceFingerprint'
  ])
    || value.protocolVersion !== 1
    || value.blockId !== FIRST_MERGE_BLOCK_ID
    || value.sourceFingerprint !== document.sourceFingerprint
    || JSON.stringify(value.members) !== JSON.stringify(expectedMembers)
    || value.predecessor !== null
    || !exactKeys(value.runFence, ['executionId', 'fenceEpoch', 'runId'])
    || value.runFence.runId !== `screenplay-run-${document.sourceFingerprint.slice(0, 16)}`
    || !validExecutionId(value.runFence.executionId)
    || value.runFence.fenceEpoch !== 1
    || !exactKeys(value.rules, ['fingerprint', 'version'])
    || value.rules.version !== FIRST_MERGE_RULE_VERSION
    || value.rules.fingerprint !== FIRST_MERGE_RULE_FINGERPRINT) {
    fail('MERGE_BLOCK_STATE_INVALID', '首个归并块冻结状态无效');
  }
  return structuredClone(value);
};

const makeState = (document) => ({
  protocolVersion: 1,
  blockId: FIRST_MERGE_BLOCK_ID,
  sourceFingerprint: document.sourceFingerprint,
  members: document.episodes.slice(0, 6).map(({ episodeIndex }) => episodeIndex),
  predecessor: null,
  runFence: {
    runId: `screenplay-run-${document.sourceFingerprint.slice(0, 16)}`,
    executionId: `execution-${randomUUID().replaceAll('-', '')}`,
    fenceEpoch: 1
  },
  rules: {
    version: FIRST_MERGE_RULE_VERSION,
    fingerprint: FIRST_MERGE_RULE_FINGERPRINT
  }
});

export const readFirstMergeBlock = async (projectRoot, document) => {
  try {
    return validateState(JSON.parse(await readFile(statePath(projectRoot), 'utf8')), document);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    if (error?.code === 'MERGE_BLOCK_STATE_INVALID') throw error;
    fail('MERGE_BLOCK_STATE_INVALID', '首个归并块冻结状态无法读取', error);
  }
};

export const ensureFirstMergeBlock = async (projectRoot, document) => {
  const existing = await readFirstMergeBlock(projectRoot, document);
  if (existing !== null) return existing;
  const candidate = makeState(document);
  try {
    await publishJsonExclusive(statePath(projectRoot), candidate);
    return structuredClone(candidate);
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    return readFirstMergeBlock(projectRoot, document);
  }
};

export const firstMergeBlockStatus = (
  state,
  { episodeStates = [], candidateResults = [], partition = null } = {}
) => {
  if (partition !== null) {
    const binding = mergeBindingFrom(partition);
    return Object.freeze({
      blockId: binding.blockId,
      members: binding.members,
      failedMembers: binding.failedMembers,
      predecessor: binding.predecessor,
      runFence: binding.runFence,
      rules: binding.rules,
      candidateReceiptHashes: binding.candidateReceiptHashes,
      partitionRevision: partition.revisionId,
      partitionHash: partition.partitionHash,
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
  const status = failedMembers.length === state.members.length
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
  return Object.freeze({
    blockId: state.blockId,
    members: [...state.members],
    failedMembers,
    predecessor: state.predecessor,
    runFence: structuredClone(state.runFence),
    rules: structuredClone(state.rules),
    candidateReceiptHashes,
    partitionRevision: null,
    partitionHash: null,
    status
  });
};
