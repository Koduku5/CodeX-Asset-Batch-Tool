import { retiredScreenplayActionError } from '../retired-screenplay-action.mjs';
import { fail } from './contracts.mjs';
import { jsonSha256 } from './episode-candidate-schema.mjs';
import {
  assertAgentMergeInvocationIntact,
  createAgentMergeInvocation,
  mergeBindingFingerprint,
  sameJson
} from './first-merge-contracts.mjs';
import { mergeBlockStatus, readMergeBlocks } from './first-merge-block-state.mjs';
import { prepareMergeInvocation } from './first-merge-invocation.mjs';
import { MergePartitionStore } from './first-merge-partition-store.mjs';
import { reduceMergeOperations } from './first-merge-reducer.mjs';
import {
  clearMergeAttemptState,
  mergeAttemptMatchesBindings,
  readMergeAttemptState,
  recordMergeAttemptFailure
} from './merge-block-attempt-state.mjs';
import { readMergeBlockInputs } from './merge-block-inputs.mjs';
import { acquireProjectMergeClaim } from './merge-lock-execution.mjs';
import { readScreenplayRun } from './run-control.mjs';
import {
  adoptMergeReduction,
  clearMergeExecutionState,
  readMergeExecutionSnapshot,
  readMergeExecutionState,
  rebindUnsubmittedMergeClaim,
  recordMergeClaim,
  recordMergeReduction,
  recordMergeTurnStart,
  recordMergeTurnResult
} from './merge-execution-state.mjs';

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
      || partition.runFence?.runId !== block.runFence.runId
      || !Number.isSafeInteger(partition.runFence?.fenceEpoch)
      || partition.runFence.fenceEpoch < 1
      || (index > 0 && partition.runFence.fenceEpoch < chain[index - 1].runFence.fenceEpoch)
      || (index > 0 && partition.runFence.fenceEpoch === chain[index - 1].runFence.fenceEpoch
        && partition.runFence.executionId !== chain[index - 1].runFence.executionId)
      || !sameJson(partition.rules, block.rules)) {
      fail('MERGE_PARTITION_STATE_INVALID', 'partition revision 链不属于当前冻结归并计划');
    }
  }
};

const committedBlockStatus = (block, partition, predecessorBlockId) => mergeBlockStatus(block, {
  partition,
  predecessorBlockId
});

const isNonRetryableMergeContractError = (error) => (
  error?.code === 'CODEX_OUTPUT_SCHEMA_INVALID'
  || String(error?.code ?? '').toLowerCase() === 'invalid_json_schema'
);

export const createMergeBlockRunner = ({
  runMergeTurn = null, recoverMatchingTurn = null, partitionMaybeFault = null, mergeMaybeFault = async () => {}
} = {}) => (
  async ({
    projectId = null,
    projectRoot,
    document,
    blockId,
    operationId,
    expectedPredecessor,
    expectedRunFence,
    runFence = null,
    authorizeCompletion = async () => {},
    commit = async (operation) => {
      await authorizeCompletion();
      return operation();
    },
    authorizeNewWork = async (operation) => operation(),
    recordInvocationIdentity = async () => {},
    settleInvocationIdentity = async () => {},
    acquireMergeClaim = acquireProjectMergeClaim,
    onCommitted = null
  }) => {
    const blocks = await readMergeBlocks(projectRoot, document);
    if (blocks === null) fail('MERGE_BLOCK_NOT_FROZEN', '归并块计划尚未冻结');
    const blockIndex = blocks.findIndex((item) => item.blockId === blockId);
    if (blockIndex < 0) fail('MERGE_BLOCK_NOT_FOUND', '归并块不属于当前冻结计划');
    if (blocks[blockIndex].protocolVersion !== 2) throw retiredScreenplayActionError();
    const requiredEpisodeIndexes = blocks.slice(0, blockIndex + 1)
      .flatMap(({ members }) => members);
    const { episodeStates, candidateResults } = await readMergeBlockInputs(
      projectRoot,
      document,
      requiredEpisodeIndexes
    );
    const plannedBlock = blocks[blockIndex];
    const block = runFence === null ? plannedBlock : { ...plannedBlock, runFence };
    const predecessorBlockId = blockIndex === 0 ? null : blocks[blockIndex - 1].blockId;
    await mergeMaybeFault('before_project_claim');
    const projectClaim = await acquireMergeClaim(projectRoot, {
      blockId,
      operationId,
      runFence: block.runFence
    });
    try {
      const complete = async (result) => {
        if (typeof onCommitted === 'function') {
          await onCommitted(result);
        }
        return result;
      };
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
      await mergeMaybeFault('after_ready');
      const replayed = await store.findOperation(operationId, prepared.invocation);
      if (replayed !== null) {
        await commit(async () => {
          await clearMergeAttemptState(projectRoot, blockId);
          await clearMergeExecutionState(projectRoot, blockId);
        });
        return complete(committedBlockStatus(block, replayed, predecessorBlockId));
      }
      const noOp = prepared.invocation.failedMembers.length === prepared.invocation.members.length;
      if (noOp) {
        const partition = await commit(async () => {
          const published = await store.publish({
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
          await clearMergeExecutionState(projectRoot, blockId);
          return published;
        });
        return complete(committedBlockStatus(block, partition, predecessorBlockId));
      }
      const binding = {
        blockId,
        operationId,
        inputFingerprint: prepared.invocation.inputFingerprint,
        runFence: structuredClone(prepared.invocation.runFence)
      };
      let previousBinding = null;
      let previousPrepared = null;
      let execution = null;
      let snapshot = await readMergeExecutionSnapshot(projectRoot, blockId);
      if (snapshot?.stage === 'turn_started' && recoverMatchingTurn) {
        await recoverMatchingTurn({ projectRoot, snapshot, sourceFingerprint: document.sourceFingerprint, commit });
        snapshot = await readMergeExecutionSnapshot(projectRoot, blockId);
      }
      if (snapshot !== null) {
        const belongsToCurrentExecution = snapshot.operationId === binding.operationId
          && snapshot.inputFingerprint === binding.inputFingerprint
          && sameJson(snapshot.runFence, binding.runFence);
        if (belongsToCurrentExecution) {
          execution = await readMergeExecutionState(projectRoot, binding);
        } else {
          if (snapshot.stage === 'turn_started') {
            fail('MERGE_TURN_OUTCOME_UNKNOWN', '旧 epoch turn 已开始但没有可证明的终态，不得重复提交');
          }
          if (!['claimed', 'turn_returned', 'reduced'].includes(snapshot.stage)
            || snapshot.runFence.runId !== binding.runFence.runId
            || snapshot.runFence.fenceEpoch >= binding.runFence.fenceEpoch) {
            fail('MERGE_EXECUTION_STATE_INVALID', '旧 epoch merge 状态没有可接续的可信收据');
          }
          previousPrepared = prepareMergeInvocation({
            block: { ...plannedBlock, predecessor, runFence: snapshot.runFence },
            document,
            episodeStates,
            candidateResults,
            predecessorChain: chain.slice(0, blockIndex),
            operationId: snapshot.operationId,
            expectedPredecessor,
            expectedRunFence: snapshot.runFence
          });
          previousBinding = {
            blockId,
            operationId: snapshot.operationId,
            inputFingerprint: previousPrepared.invocation.inputFingerprint,
            runFence: structuredClone(snapshot.runFence)
          };
          execution = await readMergeExecutionState(projectRoot, previousBinding);
        }
      }
      const existingAttempt = await readMergeAttemptState(projectRoot, blockId);
      let previousAttemptBinding = previousBinding;
      if (existingAttempt !== null
        && existingAttempt.operationId === binding.operationId
        && !mergeAttemptMatchesBindings(existingAttempt, [binding, previousAttemptBinding])) {
        // A recovered current-epoch receipt can coexist with an older failure
        // budget. Recover only a fingerprint from authoritative run history;
        // the source, candidates, rules and predecessor must all still match.
        const run = await readScreenplayRun(projectRoot, document, blocks);
        for (const operation of run.operations) {
          const oldFence = operation.result.runFence;
          if (!['pause', 'continue'].includes(operation.action)
            || oldFence.fenceEpoch >= binding.runFence.fenceEpoch) continue;
          const inputFingerprint = mergeBindingFingerprint({
            ...prepared.invocation, runFence: oldFence
          });
          if (inputFingerprint === existingAttempt.inputFingerprint) {
            previousAttemptBinding = { ...binding, inputFingerprint, runFence: oldFence };
            break;
          }
        }
      }
      if (existingAttempt !== null
        && !mergeAttemptMatchesBindings(existingAttempt, [binding, previousAttemptBinding])) {
        fail('MERGE_OPERATION_CONFLICT', '归并块 retry 状态已绑定其他 operation');
      }
      if (existingAttempt?.status === 'blocked') {
        fail('MERGE_BLOCK_BLOCKED', '归并块 retry 已耗尽，必须保持 blocked');
      }
      let attempts = existingAttempt?.attempts ?? 0;
      let reduced;
      const recordFailedAttempt = async (error) => {
        const attemptState = await commit(async () => {
          await clearMergeExecutionState(projectRoot, blockId);
          return recordMergeAttemptFailure(projectRoot, {
            blockId,
            operationId,
            inputFingerprint: prepared.invocation.inputFingerprint,
            errorCode: error?.code ?? 'MERGE_AGENT_FAILURE',
            errorMessage: error?.message,
            exhausted: error?.retriesExhausted === true,
            previousBinding: previousAttemptBinding
          });
        });
        if (attemptState.status === 'blocked') {
          fail('MERGE_BLOCK_BLOCKED', '归并块 retry 已耗尽，后续 merge 不得跨越该缺口', error);
        }
        execution = null;
        return attemptState.attempts;
      };
      const reduceAndPersistExecution = async (returned, executionBinding, preparedState) => {
        let reduction;
        try {
          reduction = reduceMergeOperations({
            response: returned.response,
            invocation: preparedState.invocation,
            candidates: preparedState.candidates,
            predecessorGroups: preparedState.predecessorGroups
          });
        } catch (error) {
          attempts = await recordFailedAttempt(error);
          return null;
        }
        await mergeMaybeFault('before_reduction_persist');
        return commit(() => recordMergeReduction(
          projectRoot, executionBinding, returned, reduction
        ));
      };
      if (previousBinding !== null && execution !== null) {
        if (execution.stage === 'claimed') {
          execution = await authorizeNewWork(() => rebindUnsubmittedMergeClaim(
            projectRoot, previousBinding, binding, execution
          ));
        } else if (execution.stage === 'turn_returned') {
          execution = await reduceAndPersistExecution(
            execution, previousBinding, previousPrepared
          );
          if (execution !== null) {
            execution = await authorizeNewWork(() => adoptMergeReduction(
              projectRoot, previousBinding, binding, execution
            ));
          }
        } else {
          execution = await authorizeNewWork(() => adoptMergeReduction(
            projectRoot, previousBinding, binding, execution
          ));
        }
      }
      while (attempts < (existingAttempt?.failureLimit ?? 6)) {
        execution ??= await readMergeExecutionState(projectRoot, binding);
        execution ??= await authorizeNewWork(() => (
          recordMergeClaim(projectRoot, binding, attempts + 1)
        ));
        await mergeMaybeFault('after_claim');
        const agentInvocation = createAgentMergeInvocation(
          prepared.invocation,
          prepared.episodeCandidateResults,
          prepared.predecessorGroups
        );
        if (execution.stage === 'claimed') {
          execution = await authorizeNewWork(() => recordMergeTurnStart(
            projectRoot, binding, execution
          ));
          if (typeof runMergeTurn !== 'function') {
            throw new TypeError('runMergeTurn must be configured before block merge');
          }
          let response;
          try {
            response = await runMergeTurn(agentInvocation, Object.freeze({
              attempt: execution.attempt,
              projectId,
              operationId,
              recordInvocationIdentity,
              settleInvocationIdentity,
              assertCanStart: () => authorizeNewWork(async () => {}),
              commit,
              threadMode: execution.attempt === 1 ? 'initial' : 'new_thread'
            }));
            assertAgentMergeInvocationIntact(
              agentInvocation,
              prepared.invocation,
              prepared.episodeCandidateResults,
              prepared.predecessorGroups
            );
          } catch (error) {
            if (error?.code === 'MERGE_INVOCATION_TAMPERED') {
              await commit(() => clearMergeExecutionState(projectRoot, blockId));
              throw error;
            }
            if (isNonRetryableMergeContractError(error)) {
              await commit(() => clearMergeExecutionState(projectRoot, blockId));
              throw error;
            }
            if (error?.outcomeUnknown === true) {
              const uncertain = new Error(
                `merge exact turn 尚未证明终态，禁止启动新的 attempt：${error.code ?? 'UNKNOWN'} ${error.message ?? ''}`,
                { cause: error }
              );
              uncertain.code = 'MERGE_TURN_OUTCOME_UNKNOWN';
              uncertain.outcomeUnknown = true;
              if (typeof error.threadId === 'string') uncertain.threadId = error.threadId;
              if (typeof error.turnId === 'string') uncertain.turnId = error.turnId;
              throw uncertain;
            }
            if (error?.code === 'SCREENPLAY_RUN_PAUSED') {
              await commit(() => clearMergeExecutionState(projectRoot, blockId));
              throw error;
            }
            attempts = await recordFailedAttempt(error);
            continue;
          }
          execution = await commit(() => recordMergeTurnResult(
            projectRoot, binding, execution, response
          ));
          await mergeMaybeFault('after_turn');
        }
        if (execution.stage === 'turn_started') {
          fail('MERGE_TURN_OUTCOME_UNKNOWN', 'merge turn 已开始但没有可证明的终态，不得盲目重放');
        }
        if (execution.stage === 'turn_returned') {
          execution = await reduceAndPersistExecution(execution, binding, prepared);
          if (execution === null) continue;
          await mergeMaybeFault('after_reducer');
        }
        reduced = execution.reduction;
        break;
      }
      const partition = await commit(async () => {
        const published = await store.publish({
          invocation: prepared.invocation,
          operationId,
          operationHash: reduced.operationHash,
          groups: reduced.groups
        });
        await clearMergeAttemptState(projectRoot, blockId);
        await clearMergeExecutionState(projectRoot, blockId);
        return published;
      });
      return complete(committedBlockStatus(block, partition, predecessorBlockId));
    } finally {
      await projectClaim.release();
    }
  }
);
