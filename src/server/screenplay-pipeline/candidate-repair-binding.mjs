import { sameJson } from './first-merge-contracts.mjs';
import { readMergeBlocks } from './first-merge-block-state.mjs';
import { readScreenplayRun } from './run-control.mjs';

// A user Continue changes the execution epoch, not the immutable repair request.
// Accept it only when both fences are present in the actual run-control ledger.
export async function isRecordedRepairContinuation({ projectRoot, document, previous, next, requireCurrent = true }) {
  if (!previous || !next || previous.operationId !== next.operationId
    || previous.runFence?.runId !== next.runFence?.runId
    || !Number.isSafeInteger(previous.runFence?.fenceEpoch)
    || !Number.isSafeInteger(next.runFence?.fenceEpoch)
    || previous.runFence.fenceEpoch >= next.runFence.fenceEpoch
    || !sameJson(previous.candidateReceiptHashes, next.candidateReceiptHashes)) return false;
  const blocks = await readMergeBlocks(projectRoot, document);
  if (!blocks) return false;
  const run = await readScreenplayRun(projectRoot, document, blocks);
  const fences = [...blocks.map(block => block.runFence), ...run.operations
    .filter(operation => ['pause', 'continue'].includes(operation.action)).map(operation => operation.result.runFence)];
  return (!requireCurrent || sameJson(run.runFence, next.runFence)) && fences.some(fence => sameJson(fence, previous.runFence))
    && run.operations.some(operation => operation.action === 'continue' && sameJson(operation.result.runFence, next.runFence));
}
