import { fail } from './contracts.mjs';
import { sameJson } from './first-merge-contracts.mjs';
import { readMergeBlocks } from './first-merge-block-state.mjs';
import { MergePartitionStore } from './first-merge-partition-store.mjs';
import { assertPartitionChainForPlan, partitionReference } from './merge-block-runner.mjs';
import { prepareMergeInvocation } from './first-merge-invocation.mjs';
import { readMergeBlockInputs } from './merge-block-inputs.mjs';
import { readMergeExecutionSnapshot } from './merge-execution-state.mjs';
import { acquireProjectMergeClaim } from './merge-lock-execution.mjs';
import { readScreenplayRun } from './run-control.mjs';
import { withControlLock } from './run-control-state.mjs';
import { archiveBlockedMergeAttempt, mergeAttemptCanRetry, mergeAttemptMatchesBindings,
  readMergeAttemptState, readMergeRetryArchive } from './merge-block-attempt-state.mjs';
import { grantMatchingRetries } from './matching-retries.mjs';
import { grantNarrativeRetries } from './narrative-recovery.mjs';
import { jsonSha256 } from './episode-candidate-schema.mjs';
import { grantPendingEpisodeCandidateRepairRetries } from './episode-candidate-repair.mjs';
import { recoverMergeCandidateRevisionBasis } from './merge-candidate-revisions.mjs';

export const createBlockedMergeRetry = ({ withFrozenProjectSource }) => async ({
  projectId, blockId, operationId, expectedAttemptHash
} = {}) => withFrozenProjectSource(projectId, ({ project, document }) => requestBlockedMergeRetry({
  projectId, projectRoot: project.projectRoot, document, blockId, operationId, expectedAttemptHash
}));

export const requestBlockedMergeRetry = async ({ projectId, projectRoot, document, ...request }) => {
  // Validate request paths before creating any owner record.
  await readMergeRetryArchive(projectRoot, request);
  const blocks = await readMergeBlocks(projectRoot, document);
  if (!blocks) fail('MERGE_BLOCK_NOT_FROZEN', '归并计划尚未冻结');
  const observedRun = await readScreenplayRun(projectRoot, document, blocks);
  const claim = await acquireProjectMergeClaim(projectRoot, { blockId: request.blockId,
    operationId: request.operationId, runFence: observedRun.runFence });
  try {
    return await withControlLock(projectRoot, async () => {
      const run = await readScreenplayRun(projectRoot, document, blocks);
      const result = ({ replayed, attempt }) => ({ projectId, blockId: request.blockId,
        status: 'retry_ready', replayed, previousAttempts: attempt.attempts });
      const replay = await readMergeRetryArchive(projectRoot, request);
      if (replay) return result(await archiveBlockedMergeAttempt(projectRoot, request));
      if (!['running', 'paused'].includes(run.lifecycle) || run.completionIntent || run.activeCalls.length) {
        fail('MERGE_RETRY_BUSY', '只有没有活动调用且尚未结束的剧本任务才能重试归并');
      }
      if (!sameJson(run.runFence, observedRun.runFence) || run.operations.some((op) => op.operationId === request.operationId)) {
        fail('MERGE_RETRY_SOURCE_CHANGED', '任务控制版本或重试操作编号已变化');
      }
      const blockIndex = blocks.findIndex((block) => block.blockId === request.blockId);
      const chain = await new MergePartitionStore(projectRoot).readCommittedChain();
      assertPartitionChainForPlan(chain, blocks, document);
      if (blockIndex < 0 || blockIndex !== chain.length) fail('MERGE_RETRY_NOT_ALLOWED', '只能重试当前尚未提交的归并块');
      if (await readMergeExecutionSnapshot(projectRoot, request.blockId)) {
        fail('MERGE_RETRY_EXECUTION_UNSETTLED', '归并仍有执行收据，必须先核对原调用终态');
      }
      const attempt = await readMergeAttemptState(projectRoot, request.blockId);
      if (!mergeAttemptCanRetry(attempt)) fail('MERGE_RETRY_NOT_ALLOWED', '当前失败需要其他恢复处理，不能直接重试');
      if (jsonSha256(attempt) !== request.expectedAttemptHash) fail('MERGE_RETRY_SOURCE_CHANGED', '归并失败记录已变化，请刷新后重试');
      const inputs = await readMergeBlockInputs(projectRoot, document,
        blocks.slice(0, blockIndex + 1).flatMap((block) => block.members));
      const predecessor = partitionReference(chain.at(-1) ?? null);
      const fences = [run.runFence, blocks[blockIndex].runFence, ...run.operations
        .filter((op) => ['pause', 'continue'].includes(op.action)).map((op) => op.result.runFence)];
      const bindings = fences.map((runFence) => {
        const { invocation } = prepareMergeInvocation({ block: { ...blocks[blockIndex], predecessor, runFence },
          document, ...inputs, predecessorChain: chain, operationId: attempt.operationId,
          expectedPredecessor: predecessor, expectedRunFence: runFence });
        return { operationId: attempt.operationId, inputFingerprint: invocation.inputFingerprint };
      });
      if (!mergeAttemptMatchesBindings(attempt, bindings)) {
        for (const runFence of fences) {
          const basis = await recoverMergeCandidateRevisionBasis({ projectRoot, document,
            currentResults: inputs.candidateResults, snapshot: { operationId: attempt.operationId,
              inputFingerprint: attempt.inputFingerprint, runFence } });
          if (!basis) continue;
          const { invocation } = prepareMergeInvocation({ block: { ...blocks[blockIndex], predecessor, runFence },
            document, ...inputs, candidateResults: basis, predecessorChain: chain, operationId: attempt.operationId,
            expectedPredecessor: predecessor, expectedRunFence: runFence });
          bindings.push({ operationId: attempt.operationId, inputFingerprint: invocation.inputFingerprint });
        }
      }
      if (!mergeAttemptMatchesBindings(attempt, bindings)) fail('MERGE_RETRY_SOURCE_CHANGED', '失败记录不再匹配当前原文、候选、规则或前驱');
      await grantMatchingRetries(projectRoot, request.operationId);
      await grantNarrativeRetries(projectRoot, request.operationId);
      await grantPendingEpisodeCandidateRepairRetries({ projectRoot, document, operationId: request.operationId, mergeOperationId: attempt.operationId });
      return result(await archiveBlockedMergeAttempt(projectRoot, request));
    });
  } finally {
    await claim.release();
  }
};
