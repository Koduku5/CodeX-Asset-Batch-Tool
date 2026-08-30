import { fail } from './contracts.mjs';
import { extractEpisodeCandidates } from './episode-candidate-extraction.mjs';
import {
  readEpisodeExtractionStates,
  withEpisodeExtractionClaim
} from './episode-extraction-state.mjs';
import { mergeBlockStatus, readMergeBlocks } from './first-merge-block-state.mjs';
import { MergePartitionStore } from './first-merge-partition-store.mjs';
import { readMergeAttemptState } from './merge-block-attempt-state.mjs';
import { readMergeBlockInputs } from './merge-block-inputs.mjs';
import { assertPartitionChainForPlan } from './merge-block-runner.mjs';
import {
  beginScreenplaySchedulerOperation,
  clearMergeBlockReady,
  completeScreenplaySchedulerOperation,
  GLOBAL_EPISODE_TICKET_LIMIT,
  GLOBAL_MERGE_TICKET_LIMIT,
  markMergeBlockReady,
  recordEpisodeTicketGrant,
  readScreenplaySchedulerState,
  withScreenplayPoolCapacity,
  withScreenplaySchedulerOwner
} from './scheduler-state.mjs';

const scheduledEpisodeOperationId = (document, episodeIndex) => (
  `scheduler-${document.sourceFingerprint.slice(0, 16)}-episode-${episodeIndex}`
);

const createEpisodeChanges = () => {
  let version = 0;
  const changedProjects = [];
  const waiters = new Set();
  return Object.freeze({
    version: () => version,
    signal(projectId = null) {
      if (projectId !== null) changedProjects.push(projectId);
      version += 1;
      for (const resolve of waiters) resolve();
      waiters.clear();
    },
    wait(afterVersion) {
      if (version > afterVersion) return Promise.resolve();
      return new Promise((resolve) => { waiters.add(resolve); });
    },
    takeProjects() {
      return [...new Set(changedProjects.splice(0))];
    }
  });
};

export const createScreenplaySchedulerCoordinator = ({
  workspace,
  openProjectSession,
  runCategoryTurn,
  reconcileCategoryTurn,
  runMergeBlock,
  partitionMaybeFault = null
}) => {
  const readMergeSnapshot = async (session) => {
    const { project, document } = session.context;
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
    return mergeBlockStatus(block, {
      episodeStates,
      candidateResults,
      predecessorBlockId: blockIndex === 0 ? null : blocks[blockIndex - 1].blockId,
      predecessorPartition: blockIndex === 0 ? null : chain[blockIndex - 1],
      attemptState: await readMergeAttemptState(project.projectRoot, block.blockId)
    });
  };

  const syncMergeReadiness = async (projectId) => {
    const state = await readScreenplaySchedulerState(workspace.workspaceRoot);
    const projectState = state.projects.find((entry) => entry.projectId === projectId);
    if (!projectState) return;
    const session = await openProjectSession(projectId);
    try {
      const snapshot = await readMergeSnapshot(session);
      const ready = snapshot !== null && snapshot.deferred !== true
        && ['ready', 'waiting_noop_checkpoint'].includes(snapshot.status)
        ? snapshot
        : null;
      if (projectState.mergeReady !== null && projectState.mergeReady.blockId !== ready?.blockId) {
        await clearMergeBlockReady(
          workspace.workspaceRoot,
          projectId,
          projectState.mergeReady.blockId
        );
        projectState.mergeReady = null;
      }
      if (ready !== null && projectState.mergeReady === null) {
        await markMergeBlockReady(workspace.workspaceRoot, projectId, ready.blockId);
      }
    } finally {
      await session.close();
    }
  };

  const runEpisodePool = async (state, sessions, onTicketSettled) => {
    const projects = [];
    for (const projectState of state.projects) {
      const session = sessions.get(projectState.projectId);
      const states = await readEpisodeExtractionStates(
        session.context.project.projectRoot,
        session.context.document
      );
      const byEpisode = new Map(states.map((entry) => [entry.episodeIndex, entry]));
      const pending = session.context.document.episodes.flatMap(({ episodeIndex }) => {
        const episodeState = byEpisode.get(episodeIndex) ?? null;
        return episodeState === null || ['running', 'reconciling_outcome'].includes(episodeState.status)
          ? [{ episodeIndex, state: episodeState }]
          : [];
      });
      projects.push({ ...projectState, session, pending, active: 0 });
    }
    const active = new Set();
    let maximumActiveEpisodes = 0;
    let failure = null;
    const launch = (project, ticket) => {
      project.active += 1;
      project.session.activeEpisodes.add(ticket.episodeIndex);
      const operationId = ticket.state?.operationId
        ?? scheduledEpisodeOperationId(project.session.context.document, ticket.episodeIndex);
      const promise = withScreenplayPoolCapacity(workspace.workspaceRoot, {
        pool: 'episode', projectId: project.projectId, operationId
      }, () => withEpisodeExtractionClaim(
        project.session.context.project.projectRoot,
        ticket.episodeIndex,
        operationId,
        () => extractEpisodeCandidates({
          projectRoot: project.session.context.project.projectRoot,
          document: project.session.context.document,
          episodeIndex: ticket.episodeIndex,
          operationId,
          runCategoryTurn,
          reconcileCategoryTurn,
          recoverOnly: ticket.state !== null
        })
      )).finally(() => {
        project.active -= 1;
        project.session.activeEpisodes.delete(ticket.episodeIndex);
        active.delete(promise);
        onTicketSettled(project.projectId);
      });
      active.add(promise);
      maximumActiveEpisodes = Math.max(maximumActiveEpisodes, active.size);
    };
    while (projects.some(({ pending }) => pending.length > 0) || active.size > 0) {
      while (active.size < GLOBAL_EPISODE_TICKET_LIMIT) {
        const project = projects.filter((entry) => (
          entry.pending.length > 0 && entry.active < entry.episodeTicketLimit
        )).sort((left, right) => (
          left.episodeLastGrantedSequence - right.episodeLastGrantedSequence
          || left.admissionSequence - right.admissionSequence
          || left.projectId.localeCompare(right.projectId)
        ))[0];
        if (!project) break;
        const grant = await recordEpisodeTicketGrant(workspace.workspaceRoot, project.projectId);
        project.episodeLastGrantedSequence = grant.sequence;
        launch(project, project.pending.shift());
      }
      if (active.size > 0) {
        try {
          await Promise.race(active);
        } catch (error) {
          failure = error;
          await Promise.allSettled(active);
          break;
        }
      }
    }
    if (failure) throw failure;
    return Object.freeze({ maximumActiveEpisodes });
  };

  const runMergePool = async (
    state,
    sessions,
    { episodeChanges, episodesFinished, initialSnapshots }
  ) => {
    const projects = state.projects.map((projectState) => ({
      ...projectState,
      session: sessions.get(projectState.projectId),
      ready: null,
      active: false
    }));
    const refresh = async (project, supplied = null) => {
      const snapshot = supplied ?? await readMergeSnapshot(project.session);
      if (snapshot?.deferred === true) {
        project.ready = null;
        return;
      }
      const ready = snapshot !== null
        && ['ready', 'waiting_noop_checkpoint'].includes(snapshot.status)
        ? snapshot
        : null;
      if (ready === null) {
        if (project.mergeReady !== null) {
          await clearMergeBlockReady(
            workspace.workspaceRoot,
            project.projectId,
            project.mergeReady.blockId
          );
          project.mergeReady = null;
        }
        project.ready = null;
        return;
      }
      if (project.mergeReady !== null && project.mergeReady.blockId !== ready.blockId) {
        await clearMergeBlockReady(
          workspace.workspaceRoot,
          project.projectId,
          project.mergeReady.blockId
        );
        project.mergeReady = null;
      }
      project.mergeReady ??= await markMergeBlockReady(
        workspace.workspaceRoot,
        project.projectId,
        ready.blockId
      );
      project.ready = ready;
    };
    let observedVersion = episodeChanges.version();
    for (const project of projects) await refresh(project, initialSnapshots.get(project.projectId));
    const active = new Set();
    let maximumActiveMerges = 0;
    let failure = null;
    const launch = (project) => {
      const ready = project.ready;
      const operationId = `scheduler-${ready.runFence.runId}-${ready.blockId}`;
      project.active = true;
      project.ready = null;
      const promise = withScreenplayPoolCapacity(workspace.workspaceRoot, {
        pool: 'merge', projectId: project.projectId, operationId
      }, () => runMergeBlock({
        projectRoot: project.session.context.project.projectRoot,
        document: project.session.context.document,
        blockId: ready.blockId,
        operationId,
        expectedPredecessor: ready.predecessor,
        expectedRunFence: ready.runFence,
        onCommitted: async () => {
          await clearMergeBlockReady(workspace.workspaceRoot, project.projectId, ready.blockId);
          project.mergeReady = null;
          await refresh(project);
        }
      })).finally(() => {
        project.active = false;
        active.delete(promise);
      });
      active.add(promise);
      maximumActiveMerges = Math.max(maximumActiveMerges, active.size);
    };
    while (true) {
      while (active.size < GLOBAL_MERGE_TICKET_LIMIT) {
        const project = projects.filter((entry) => entry.ready !== null && !entry.active)
          .sort((left, right) => (
            left.mergeReady.readySequence - right.mergeReady.readySequence
            || left.admissionSequence - right.admissionSequence
            || left.projectId.localeCompare(right.projectId)
          ))[0];
        if (!project) break;
        launch(project);
      }
      if (active.size === 0 && episodesFinished()) {
        for (const project of projects) await refresh(project);
        if (projects.every(({ ready }) => ready === null)) break;
        continue;
      }
      if (active.size === 0) {
        await episodeChanges.wait(observedVersion);
      } else {
        try {
          await Promise.race([...active, episodeChanges.wait(observedVersion)]);
        } catch (error) {
          failure = error;
          await Promise.allSettled(active);
          break;
        }
      }
      const changedVersion = episodeChanges.version();
      if (changedVersion > observedVersion || episodesFinished()) {
        observedVersion = changedVersion;
        const changedProjectIds = episodeChanges.takeProjects();
        for (const projectId of changedProjectIds) {
          const project = projects.find((entry) => entry.projectId === projectId);
          if (project && !project.active) await refresh(project);
        }
        if (episodesFinished()) {
          for (const project of projects.filter(({ active: isActive }) => !isActive)) {
            if (!changedProjectIds.includes(project.projectId)) await refresh(project);
          }
        }
      }
    }
    if (failure) throw failure;
    return Object.freeze({ maximumActiveMerges });
  };

  const run = async ({ operationId }) => withScreenplaySchedulerOwner(
    workspace.workspaceRoot,
    operationId,
    async () => {
      const schedulerOperation = await beginScreenplaySchedulerOperation(
        workspace.workspaceRoot,
        operationId
      );
      if (schedulerOperation.replayed) return schedulerOperation.result;
      const state = await readScreenplaySchedulerState(workspace.workspaceRoot);
      const sessions = new Map();
      try {
        for (const project of state.projects) {
          sessions.set(project.projectId, await openProjectSession(project.projectId));
        }
        const initialSnapshots = new Map();
        for (const [projectId, session] of sessions) {
          initialSnapshots.set(projectId, await readMergeSnapshot(session));
        }
        const episodeChanges = createEpisodeChanges();
        let episodeFinished = false;
        const episodePromise = runEpisodePool(
          state,
          sessions,
          (projectId) => episodeChanges.signal(projectId)
        ).finally(() => {
          episodeFinished = true;
          episodeChanges.signal();
        });
        const mergePromise = runMergePool(state, sessions, {
          episodeChanges,
          episodesFinished: () => episodeFinished,
          initialSnapshots
        });
        const [episodeOutcome, mergeOutcome] = await Promise.allSettled([
          episodePromise,
          mergePromise
        ]);
        if (episodeOutcome.status === 'rejected') throw episodeOutcome.reason;
        if (mergeOutcome.status === 'rejected') throw mergeOutcome.reason;
        return completeScreenplaySchedulerOperation(workspace.workspaceRoot, operationId, {
          operationId,
          maximumActiveEpisodes: episodeOutcome.value.maximumActiveEpisodes,
          maximumActiveMerges: mergeOutcome.value.maximumActiveMerges
        });
      } finally {
        await Promise.all([...sessions.values()].map((session) => session.close()));
      }
    }
  );

  return Object.freeze({ run, syncMergeReadiness });
};
