import { episodeOperationIdIsValid } from './episode-extraction-contracts.mjs';
import { fail } from './contracts.mjs';
import { jsonSha256 } from './episode-candidate-schema.mjs';
import {
  mergeBindingFingerprint,
  mergeBindingFrom,
  sameJson
} from './first-merge-contracts.mjs';

export const prepareFirstMergeInvocation = ({
  block,
  document,
  episodeStates,
  candidateResults,
  operationId,
  expectedPredecessor,
  expectedRunFence
}) => {
  if (!episodeOperationIdIsValid(operationId)) {
    fail('INVALID_OPERATION_ID', 'merge operationId 格式无效');
  }
  if (!sameJson(expectedPredecessor, block.predecessor)) {
    fail('MERGE_PREDECESSOR_CONFLICT', '首个归并块 predecessor 与调用前提不一致');
  }
  if (!sameJson(expectedRunFence, block.runFence)) {
    fail('MERGE_RUN_FENCE_CONFLICT', '首个归并块 run fence 与调用前提不一致');
  }
  const stateByEpisode = new Map(episodeStates.map((state) => [state.episodeIndex, state]));
  const resultByEpisode = new Map(candidateResults.map((result) => [result.episodeIndex, result]));
  const failedMembers = [];
  const candidateReceiptHashes = [];
  const candidates = [];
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
    candidates.push(...receipt.candidates);
  }
  if (failedMembers.length === block.members.length) {
    fail(
      'MERGE_ALL_FAILED_BLOCK_DEFERRED',
      '全失败归并块的宿主 no-op checkpoint 属于 Issue #11，当前不得调用 Agent 或发布'
    );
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
    operationId
  });
};
