import { fail } from './contracts.mjs';
import { readEpisodeExtractionStates } from './episode-extraction-state.mjs';
import { episodeHasUnresolvedFailure } from './episode-failure-gate.mjs';
import { mergeBlockStatus, readMergeBlocks } from './first-merge-block-state.mjs';
import { MergePartitionStore } from './first-merge-partition-store.mjs';
import { readMergeAttemptState } from './merge-block-attempt-state.mjs';
import { readMergeBlockInputs } from './merge-block-inputs.mjs';
import { assertPartitionChainForPlan } from './merge-block-runner.mjs';
import { readScreenplayRun } from './run-control.mjs';
import {
  clearMergeBlockReady,
  deregisterScreenplaySchedulerProject,
  markMergeBlockReady,
  readScreenplaySchedulerState
} from './scheduler-state.mjs';

export const createSchedulerMergeReadiness = ({
  workspace,
  openProjectSession,
  partitionMaybeFault
}) => {
  const readMergeSnapshot = async (session) => {
    const { project, document } = session.context;
    if ((await readEpisodeExtractionStates(project.projectRoot, document)).some(episodeHasUnresolvedFailure)) {
      return Object.freeze({ status: 'waiting_episode_failure' });
    }
    const blocks = await readMergeBlocks(project.projectRoot, document);
    if (blocks === null) fail('MERGE_BLOCK_NOT_FROZEN', '归并块计划尚未冻结');
    const store = new MergePartitionStore(project.projectRoot, {
      maybeFault: partitionMaybeFault ?? undefined
    });
    const chain = await store.readCommittedChain();
    assertPartitionChainForPlan(chain, blocks, document);
    if (chain.length === blocks.length) return null;
    const blockIndex = chain.length;
    const block = blocks[blockIndex];
    if (block.members.some((episodeIndex) => session.activeEpisodes.has(episodeIndex))) {
      return Object.freeze({ deferred: true });
    }
    const { episodeStates, candidateResults } = await readMergeBlockInputs(
      project.projectRoot,
      document,
      block.members
    );
    const attemptState = await readMergeAttemptState(project.projectRoot, block.blockId);
    return mergeBlockStatus(block, {
      episodeStates,
      candidateResults,
      predecessorBlockId: blockIndex === 0 ? null : blocks[blockIndex - 1].blockId,
      predecessorPartition: blockIndex === 0 ? null : chain[blockIndex - 1],
      // Retry is executable only if the underlying inputs and predecessor are
      // still ready. The runner validates its durable binding and retry budget.
      attemptState: attemptState?.status === 'retrying' ? null : attemptState
    });
  };

  const applyMergeReadyState = async (projectState, snapshot) => {
    if (snapshot?.deferred === true) return null;
    const ready = snapshot !== null && ['ready', 'waiting_noop_checkpoint'].includes(snapshot.status)
      ? snapshot : null;
    if (projectState.mergeReady !== null && projectState.mergeReady.blockId !== ready?.blockId) {
      await clearMergeBlockReady(
        workspace.workspaceRoot,
        projectState.projectId,
        projectState.mergeReady.blockId
      );
      projectState.mergeReady = null;
    }
    if (ready !== null && projectState.mergeReady === null) {
      projectState.mergeReady = await markMergeBlockReady(
        workspace.workspaceRoot,
        projectState.projectId,
        ready.blockId
      );
    }
    return ready;
  };

  const syncMergeReadiness = async (projectId) => {
    const state = await readScreenplaySchedulerState(workspace.workspaceRoot);
    const projectState = state.projects.find((entry) => entry.projectId === projectId);
    if (!projectState) return;
    let session;
    try {
      session = await openProjectSession(projectId);
    } catch (error) {
      if (error?.code === 'PROJECT_NOT_FOUND') {
        await deregisterScreenplaySchedulerProject(workspace.workspaceRoot, projectId);
        return;
      }
      throw error;
    }
    try {
      const { project, document } = session.context;
      const blocks = await readMergeBlocks(project.projectRoot, document);
      const run = await readScreenplayRun(project.projectRoot, document, blocks);
      if (run.lifecycle !== 'running') {
        if (['cancelled', 'completed'].includes(run.lifecycle)) {
          await deregisterScreenplaySchedulerProject(workspace.workspaceRoot, projectId);
        }
        return;
      }
      await applyMergeReadyState(projectState, await readMergeSnapshot(session));
    } finally {
      await session.close();
    }
  };

  return Object.freeze({ applyMergeReadyState, readMergeSnapshot, syncMergeReadiness });
};
