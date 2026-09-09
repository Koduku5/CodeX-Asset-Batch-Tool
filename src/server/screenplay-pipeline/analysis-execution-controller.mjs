import { fail } from './contracts.mjs';
import { extractEpisodeCandidates } from './episode-candidate-extraction.mjs';
import { assertEpisodeQueueOpen } from './episode-failure-gate.mjs';
import { withEpisodeExtractionClaim } from './episode-extraction-state.mjs';
import { readMergeBlocks } from './first-merge-block-state.mjs';
import { tryAcquireProjectMergeClaim } from './merge-lock-execution.mjs';
import {
  admitScreenplayCall,
  assertScreenplayCallActive,
  recordScreenplayCallIdentity,
  withScreenplayCallCommit,
  withScreenplayCallSettlement,
  withScreenplayNewWork
} from './run-control.mjs';
import { createScreenplaySchedulerCoordinator } from './scheduler-coordinator.mjs';
import {
  admitScreenplaySchedulerProject,
  withScreenplayPoolCapacity
} from './scheduler-state.mjs';

const MAX_MERGE_CLAIM_ATTEMPTS = 1000;
const waitForMergeClaim = () => new Promise((resolve) => setTimeout(resolve, 10));

export const createScreenplayAnalysisExecutionController = ({
  workspace,
  activeExtractions,
  trackAdmittedWork,
  withFrozenProjectSource,
  prepareCapacityWaitAuthorization,
  promptedEpisodeSession,
  runMergeBlock,
  partitionMaybeFault
}) => {
  const executeEpisode = async ({ projectId, episodeIndex, operationId, recoverOnly = false }) => {
    const claimKey = `${projectId}\0${episodeIndex}`;
    const active = activeExtractions.get(claimKey);
    if (active) {
      if (active.operationId === operationId) return active.promise;
      fail('EPISODE_EXTRACTION_OPERATION_CONFLICT', '该剧集正在执行不同 operation 的候选提取');
    }
    const promise = withFrozenProjectSource(
      projectId,
      async ({ project, document }) => {
        const blocks = await readMergeBlocks(project.projectRoot, document);
        const admission = await admitScreenplayCall(project.projectRoot, document, blocks, {
          kind: 'episode', key: String(episodeIndex), operationId
        });
        return withScreenplayCallSettlement(
          project.projectRoot,
          document,
          blocks,
          admission,
          () => withEpisodeExtractionClaim(
            project.projectRoot,
            episodeIndex,
            operationId,
            () => extractEpisodeCandidates({
              projectRoot: project.projectRoot,
              projectId,
              document,
              episodeIndex,
              operationId,
              runEpisodeSession: promptedEpisodeSession,
              recoverOnly,
              authorizeCategoryAttempt: async ({ startingEpisode }) => {
                await assertScreenplayCallActive(project.projectRoot, document, blocks, admission, { newWork: true });
                if (startingEpisode) await assertEpisodeQueueOpen(project.projectRoot, document, episodeIndex);
              },
              authorizeCompletion: () => assertScreenplayCallActive(
                project.projectRoot, document, blocks, admission
              ),
              commit: (commitOperation) => withScreenplayCallCommit(
                project.projectRoot, document, blocks, admission, commitOperation
              ),
              recordInvocationIdentity: (identity) => recordScreenplayCallIdentity(
                project.projectRoot, document, blocks, admission, identity
              )
            })
          )
        );
      }
    );
    activeExtractions.set(claimKey, { operationId, promise });
    try {
      return await promise;
    } finally {
      if (activeExtractions.get(claimKey)?.promise === promise) activeExtractions.delete(claimKey);
    }
  };

  const openScheduledProject = async (projectId) => {
    let releaseSession;
    let resolveContext;
    let rejectContext;
    const holdSession = new Promise((resolve) => { releaseSession = resolve; });
    const contextPromise = new Promise((resolve, reject) => {
      resolveContext = resolve;
      rejectContext = reject;
    });
    const execution = withFrozenProjectSource(projectId, async (context) => {
      resolveContext(context);
      await holdSession;
    });
    execution.catch(rejectContext);
    const context = await contextPromise;
    return Object.freeze({
      context,
      activeEpisodes: new Set(),
      async close() {
        releaseSession();
        await execution;
      }
    });
  };

  const schedulerCoordinator = createScreenplaySchedulerCoordinator({
    workspace,
    openProjectSession: openScheduledProject,
    runEpisodeSession: promptedEpisodeSession,
    runMergeBlock,
    partitionMaybeFault
  });

  const runAdmittedMerge = async ({ project, document }, {
    blockId, operationId, expectedPredecessor, expectedRunFence, onCommitted = null
  }) => {
    const blocks = await readMergeBlocks(project.projectRoot, document);
    const admission = await admitScreenplayCall(project.projectRoot, document, blocks, {
      kind: 'merge', key: blockId, operationId
    });
    const acquireAuthorizedMergeClaim = async (claimProjectRoot, binding) => {
      for (let attempt = 0; attempt < MAX_MERGE_CLAIM_ATTEMPTS; attempt += 1) {
        const claim = await withScreenplayNewWork(
          project.projectRoot,
          document,
          blocks,
          admission,
          () => tryAcquireProjectMergeClaim(claimProjectRoot, binding)
        );
        if (claim !== null) return claim;
        await waitForMergeClaim();
      }
      fail('MERGE_BUSY', '项目已有活动 merge owner');
    };
    return withScreenplayCallSettlement(
      project.projectRoot,
      document,
      blocks,
      admission,
      () => runMergeBlock({
        projectId: project.projectId,
        projectRoot: project.projectRoot,
        document,
        blockId,
        operationId,
        expectedPredecessor,
        expectedRunFence,
        runFence: admission.runFence,
        authorizeCompletion: () => assertScreenplayCallActive(
          project.projectRoot, document, blocks, admission
        ),
        commit: (commitOperation) => withScreenplayCallCommit(
          project.projectRoot, document, blocks, admission, commitOperation
        ),
        recordInvocationIdentity: (identity) => recordScreenplayCallIdentity(
          project.projectRoot, document, blocks, admission, identity
        ),
        onCommitted,
        authorizeNewWork: (operation) => withScreenplayNewWork(
          project.projectRoot, document, blocks, admission, operation
        ),
        acquireMergeClaim: acquireAuthorizedMergeClaim
      })
    );
  };

  const merge = async ({
    projectId, blockId = 'block-001', operationId, expectedPredecessor, expectedRunFence
  } = {}) => {
    await admitScreenplaySchedulerProject(workspace.workspaceRoot, projectId);
    const authorizeWait = await prepareCapacityWaitAuthorization(projectId);
    return trackAdmittedWork(projectId, withScreenplayPoolCapacity(workspace.workspaceRoot, {
      pool: 'merge', projectId, operationId, authorizeWait
    }, () => withFrozenProjectSource(projectId, (context) => runAdmittedMerge(context, {
          blockId,
          operationId,
          expectedPredecessor,
          expectedRunFence,
          onCommitted: () => schedulerCoordinator.syncMergeReadiness(projectId)
        }))));
  };

  return Object.freeze({ executeEpisode, merge, schedulerCoordinator });
};
