import {
  acquirePipelineLock,
  releasePipelineLock
} from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';

import { fail, screenplayPipelinePaths } from './contracts.mjs';
import { readEpisodeCandidateResults } from './episode-candidate-store.mjs';
import { jsonSha256 } from './episode-candidate-schema.mjs';
import { readEpisodeExtractionStates } from './episode-extraction-state.mjs';
import {
  assertAgentMergeInvocationIntact,
  createAgentMergeInvocation,
  sameJson
} from './first-merge-contracts.mjs';
import { mergeBlockStatus, readMergeBlocks } from './first-merge-block-state.mjs';
import { prepareMergeInvocation } from './first-merge-invocation.mjs';
import { MergePartitionStore } from './first-merge-partition-store.mjs';
import { reduceMergeOperations } from './first-merge-reducer.mjs';
import {
  clearMergeAttemptState,
  readMergeAttemptState,
  recordMergeAttemptFailure
} from './merge-block-attempt-state.mjs';

export const partitionReference = (partition) => partition === null ? null : ({
  revisionId: partition.revisionId,
  partitionHash: partition.partitionHash
});

export const assertPartitionChainForPlan = (chain, blocks, document) => {
  if (chain.length > blocks.length) {
    fail('MERGE_PARTITION_STATE_INVALID', 'partition 链超出冻结归并计划');
  }
  for (const [index, partition] of chain.entries()) {
    const block = blocks[index];
    const predecessor = index === 0 ? null : partitionReference(chain[index - 1]);
    if (partition.blockId !== block.blockId
      || partition.sourceFingerprint !== document.sourceFingerprint
      || !sameJson(partition.members, block.members)
      || !sameJson(partition.predecessor, predecessor)
      || !sameJson(partition.runFence, block.runFence)
      || !sameJson(partition.rules, block.rules)) {
      fail('MERGE_PARTITION_STATE_INVALID', 'partition revision 链不属于当前冻结归并计划');
    }
  }
};

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export const withProjectMergeOwner = async (
  projectRoot,
  { blockId, operationId, runFence },
  operation
) => {
  const lockPath = screenplayPipelinePaths(projectRoot).mergeBlockClaimLock;
  let lock = null;
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    try {
      lock = await acquirePipelineLock(lockPath, {
        kind: 'screenplay_merge',
        key: blockId,
        operationId,
        executionId: runFence.executionId,
        fenceEpoch: runFence.fenceEpoch,
        runId: runFence.runId,
        leaseMode: 'transient'
      }, { checkTransaction: false, recoverStale: attempt % 100 === 0 });
      break;
    } catch (error) {
      if (error?.code !== 'PIPELINE_LOCKED') throw error;
      await wait(10);
    }
  }
  if (lock === null) fail('MERGE_BUSY', '项目已有活动 merge owner');
  try {
    return await operation();
  } finally {
    await releasePipelineLock(lockPath, { token: lock.token });
  }
};

const committedBlockStatus = (block, partition, predecessorBlockId) => mergeBlockStatus(block, {
  partition,
  predecessorBlockId
});

export const createMergeBlockRunner = ({ runMergeTurn = null, partitionMaybeFault = null } = {}) => (
  async ({ projectRoot, document, blockId, operationId, expectedPredecessor, expectedRunFence }) => {
    const [blocks, episodeStates, candidateResults] = await Promise.all([
      readMergeBlocks(projectRoot, document),
      readEpisodeExtractionStates(projectRoot, document),
      readEpisodeCandidateResults(projectRoot, document)
    ]);
    if (blocks === null) fail('MERGE_BLOCK_NOT_FROZEN', '归并块计划尚未冻结');
    const blockIndex = blocks.findIndex((item) => item.blockId === blockId);
    if (blockIndex < 0) fail('MERGE_BLOCK_NOT_FOUND', '归并块不属于当前冻结计划');
    const block = blocks[blockIndex];
    const predecessorBlockId = blockIndex === 0 ? null : blocks[blockIndex - 1].blockId;
    return withProjectMergeOwner(projectRoot, {
      blockId,
      operationId,
      runFence: block.runFence
    }, async () => {
      const store = new MergePartitionStore(projectRoot, {
        maybeFault: partitionMaybeFault ?? undefined
      });
      const chain = await store.readCommittedChain();
      assertPartitionChainForPlan(chain, blocks, document);
      if (blockIndex > chain.length) {
        fail('MERGE_PREDECESSOR_NOT_COMMITTED', '归并块 predecessor 尚未持久提交');
      }
      const predecessorPartition = blockIndex === 0 ? null : chain[blockIndex - 1];
      const predecessor = partitionReference(predecessorPartition);
      const prepared = prepareMergeInvocation({
        block: { ...block, predecessor },
        document,
        episodeStates,
        candidateResults,
        predecessorChain: chain.slice(0, blockIndex),
        operationId,
        expectedPredecessor,
        expectedRunFence
      });
      const replayed = await store.findOperation(operationId, prepared.invocation);
      if (replayed !== null) {
        await clearMergeAttemptState(projectRoot, blockId);
        return committedBlockStatus(block, replayed, predecessorBlockId);
      }
      const noOp = prepared.invocation.failedMembers.length === prepared.invocation.members.length;
      if (noOp) {
        const partition = await store.publish({
          invocation: prepared.invocation,
          operationId,
          operationHash: jsonSha256({
            type: 'noop_checkpoint',
            inputFingerprint: prepared.invocation.inputFingerprint
          }),
          groups: structuredClone(predecessorPartition?.groups ?? []),
          checkpointType: 'noop'
        });
        await clearMergeAttemptState(projectRoot, blockId);
        return committedBlockStatus(block, partition, predecessorBlockId);
      }
      if (typeof runMergeTurn !== 'function') {
        throw new TypeError('runMergeTurn must be configured before block merge');
      }
      const existingAttempt = await readMergeAttemptState(projectRoot, blockId);
      if (existingAttempt !== null
        && (existingAttempt.operationId !== operationId
          || existingAttempt.inputFingerprint !== prepared.invocation.inputFingerprint)) {
        fail('MERGE_OPERATION_CONFLICT', '归并块 retry 状态已绑定其他 operation');
      }
      if (existingAttempt?.status === 'blocked') {
        fail('MERGE_BLOCK_BLOCKED', '归并块 retry 已耗尽，必须保持 blocked');
      }
      let attempts = existingAttempt?.attempts ?? 0;
      let reduced;
      while (attempts < 3) {
        const agentInvocation = createAgentMergeInvocation(
          prepared.invocation,
          prepared.candidates,
          prepared.predecessorGroups
        );
        try {
          const attempt = attempts + 1;
          const response = await runMergeTurn(agentInvocation, Object.freeze({
            attempt,
            threadMode: attempt === 1 ? 'initial' : 'new_thread'
          }));
          assertAgentMergeInvocationIntact(
            agentInvocation,
            prepared.invocation,
            prepared.candidates,
            prepared.predecessorGroups
          );
          reduced = reduceMergeOperations({
            response,
            invocation: prepared.invocation,
            candidates: prepared.candidates,
            predecessorGroups: prepared.predecessorGroups
          });
          break;
        } catch (error) {
          if (error?.code === 'MERGE_INVOCATION_TAMPERED') throw error;
          const attemptState = await recordMergeAttemptFailure(projectRoot, {
            blockId,
            operationId,
            inputFingerprint: prepared.invocation.inputFingerprint,
            errorCode: error?.code ?? 'MERGE_AGENT_FAILURE'
          });
          attempts = attemptState.attempts;
          if (attemptState.status === 'blocked') {
            fail('MERGE_BLOCK_BLOCKED', '归并块 retry 已耗尽，后续 merge 不得跨越该缺口', error);
          }
        }
      }
      const partition = await store.publish({
        invocation: prepared.invocation,
        operationId,
        operationHash: reduced.operationHash,
        groups: reduced.groups
      });
      await clearMergeAttemptState(projectRoot, blockId);
      return committedBlockStatus(block, partition, predecessorBlockId);
    });
  }
);
