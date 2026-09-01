import { episodeOperationIdIsValid } from './episode-extraction-contracts.mjs';
import { fail } from './contracts.mjs';
import { EPISODE_CANDIDATE_CATEGORIES, jsonSha256 } from './episode-candidate-schema.mjs';
import {
  exactKeys,
  MERGE_REVIEW_REASONS,
  mergeBindingFingerprint,
  mergeBindingFrom,
  sameJson
} from './first-merge-contracts.mjs';

const GROUP_KEYS = Object.freeze([
  'candidateIds', 'category', 'groupId', 'referenceCandidateId'
]);
const CURRENT_GROUP_KEYS = Object.freeze([...GROUP_KEYS, 'reviewReasons']);
const RECEIPT_BINDING_KEYS = Object.freeze(['episodeIndex', 'receiptHash']);
const SHA256 = /^[a-f0-9]{64}$/u;

const predecessorReference = (partition) => partition === null ? null : ({
  revisionId: partition.revisionId,
  partitionHash: partition.partitionHash
});

export const prepareMergeInvocation = ({
  block,
  document,
  episodeStates,
  candidateResults,
  predecessorChain = [],
  operationId,
  expectedPredecessor,
  expectedRunFence
}) => {
  if (!episodeOperationIdIsValid(operationId)) {
    fail('INVALID_OPERATION_ID', 'merge operationId 格式无效');
  }
  if (!sameJson(expectedPredecessor, block.predecessor)) {
    fail('MERGE_PREDECESSOR_CONFLICT', '归并块 predecessor 与调用前提不一致');
  }
  if (!sameJson(expectedRunFence, block.runFence)) {
    fail('MERGE_RUN_FENCE_CONFLICT', '归并块 run fence 与调用前提不一致');
  }
  if (!Array.isArray(predecessorChain)) {
    fail('MERGE_PARTITION_STATE_INVALID', 'predecessor partition 链无效');
  }
  const predecessorPartition = predecessorChain.at(-1) ?? null;
  if (!sameJson(predecessorReference(predecessorPartition), block.predecessor)) {
    fail('MERGE_PREDECESSOR_CONFLICT', '归并块 predecessor 内容与已持久 revision 不一致');
  }
  const stateByEpisode = new Map(episodeStates.map((state) => [state.episodeIndex, state]));
  const resultByEpisode = new Map(candidateResults.map((result) => [result.episodeIndex, result]));
  const predecessorReceiptHashes = new Map();
  for (const partition of predecessorChain) {
    for (const binding of partition.candidateReceiptHashes) {
      if (!exactKeys(binding, RECEIPT_BINDING_KEYS)
        || !Number.isSafeInteger(binding.episodeIndex)
        || binding.episodeIndex < 1
        || !SHA256.test(binding.receiptHash ?? '')
        || predecessorReceiptHashes.has(binding.episodeIndex)) {
        fail('MERGE_PARTITION_STATE_INVALID', 'predecessor candidate receipt 绑定无效');
      }
      const result = resultByEpisode.get(binding.episodeIndex);
      if (!result || jsonSha256(result) !== binding.receiptHash) {
        fail('MERGE_PREDECESSOR_RECEIPT_CONFLICT', 'predecessor candidate receipt 内容已偏离持久分区');
      }
      predecessorReceiptHashes.set(binding.episodeIndex, binding.receiptHash);
    }
  }
  const candidateById = new Map();
  for (const result of candidateResults) {
    for (const candidate of result.candidates) {
      if (candidateById.has(candidate.candidateId)) {
        fail('MERGE_CANDIDATE_SET_INVALID', '归并输入含重复候选身份');
      }
      candidateById.set(candidate.candidateId, candidate);
    }
  }
  const predecessorGroups = structuredClone(predecessorPartition?.groups ?? []);
  const predecessorCandidates = [];
  const predecessorCandidateIds = new Set();
  for (const group of predecessorGroups) {
    const legacyGroup = exactKeys(group, GROUP_KEYS);
    if ((!legacyGroup && !exactKeys(group, CURRENT_GROUP_KEYS))
      || typeof group.groupId !== 'string'
      || !EPISODE_CANDIDATE_CATEGORIES.includes(group.category)
      || !Array.isArray(group.candidateIds)
      || group.candidateIds.length === 0
      || !group.candidateIds.includes(group.referenceCandidateId)
      || (!legacyGroup && (!Array.isArray(group.reviewReasons)
        || group.reviewReasons.some((reason) => !MERGE_REVIEW_REASONS.includes(reason))
        || new Set(group.reviewReasons).size !== group.reviewReasons.length))) {
      fail('MERGE_PARTITION_STATE_INVALID', 'predecessor partition group 结构无效');
    }
    for (const candidateId of group.candidateIds) {
      const candidate = candidateById.get(candidateId);
      if (!candidate || candidate.category !== group.category
        || predecessorCandidateIds.has(candidateId)
        || !predecessorReceiptHashes.has(candidate.episodeIndex)) {
        fail('MERGE_PARTITION_STATE_INVALID', 'predecessor partition group 无法绑定已验证候选');
      }
      predecessorCandidateIds.add(candidateId);
      predecessorCandidates.push(candidate);
    }
  }
  const failedMembers = [];
  const candidateReceiptHashes = [];
  const candidates = [...predecessorCandidates];
  const includedEpisodeIndexes = [...predecessorReceiptHashes.keys()];
  for (const episodeIndex of block.members) {
    const state = stateByEpisode.get(episodeIndex);
    if (state?.status === 'failed_confirmed') {
      failedMembers.push(episodeIndex);
      continue;
    }
    if (state?.status === 'cancelled') {
      fail('MERGE_BLOCK_NOT_MERGEABLE', `剧集 ${episodeIndex} 已取消，不得进入归并`);
    }
    if (state?.status !== 'succeeded') {
      fail('MERGE_BLOCK_NOT_READY', `剧集 ${episodeIndex} 尚未达到可归并终态`);
    }
    const receipt = resultByEpisode.get(episodeIndex);
    if (!receipt || receipt.operationId !== state.operationId
      || receipt.sourceFingerprint !== document.sourceFingerprint) {
      fail('MERGE_CANDIDATE_RECEIPT_INVALID', `剧集 ${episodeIndex} 缺少已复验候选 receipt`);
    }
    candidateReceiptHashes.push({
      episodeIndex,
      receiptHash: jsonSha256(receipt)
    });
    includedEpisodeIndexes.push(episodeIndex);
    candidates.push(...receipt.candidates);
  }
  const basis = mergeBindingFrom({
    blockId: block.blockId,
    members: [...block.members],
    candidateReceiptHashes,
    failedMembers,
    predecessor: block.predecessor,
    runFence: structuredClone(block.runFence),
    rules: structuredClone(block.rules),
    sourceFingerprint: document.sourceFingerprint
  });
  return Object.freeze({
    invocation: Object.freeze({
      ...basis,
      inputFingerprint: mergeBindingFingerprint(basis)
    }),
    candidates: structuredClone(candidates),
    episodeCandidateResults: includedEpisodeIndexes.map((episodeIndex) => (
      structuredClone(resultByEpisode.get(episodeIndex))
    )),
    predecessorGroups,
    operationId
  });
};

// Ticket 08 compatibility: the invocation contract now applies to every block.
export const prepareFirstMergeInvocation = prepareMergeInvocation;
