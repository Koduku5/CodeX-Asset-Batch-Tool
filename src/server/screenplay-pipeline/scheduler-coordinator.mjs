import { fail } from './contracts.mjs';
import { extractEpisodeCandidates } from './episode-candidate-extraction.mjs';
import { assertEpisodeQueueOpen, episodeHasUnresolvedFailure } from './episode-failure-gate.mjs';
import { readEpisodeExtractionStates, withEpisodeExtractionClaim } from './episode-extraction-state.mjs';
import { readMergeBlocks } from './first-merge-block-state.mjs';
import { acquireProjectMergeClaim } from './merge-lock-execution.mjs';
import {
  admitScreenplayCall,
  assertScreenplayCallActive,
  assertScreenplayRunWritable,
  readScreenplayRun,
  recordScreenplayCallIdentity,
  withScreenplayCallCommit,
  withScreenplayCallSettlement,
  withScreenplayNewWork
} from './run-control.mjs';
import {
  beginScreenplaySchedulerOperation,
  clearMergeBlockReady,
  completeScreenplaySchedulerOperation,
  deregisterScreenplaySchedulerProject,
  GLOBAL_AGENT_SESSION_LIMIT,
  GLOBAL_EPISODE_TICKET_LIMIT,
  readScreenplaySchedulerState,
  withScreenplayPoolCapacity,
  withScreenplaySchedulerOwner
} from './scheduler-state.mjs';
import { createSchedulerMergeReadiness } from './scheduler-merge-readiness.mjs';
import { createSchedulerRequestQueue } from './scheduler-request-queue.mjs';
import {
  createEpisodeChanges,
  createProjectRunControl,
  PROJECT_LOCAL_EXIT_CODES,
  scheduledEpisodeOperationId
} from './scheduler-coordinator-support.mjs';

export const createScreenplaySchedulerCoordinator = ({
  workspace,
  openProjectSession,
  runEpisodeSession,
  runMergeBlock,
  partitionMaybeFault = null
}) => {
  const activeProjectRuns = new Map();
  const retiredProjectAdmissions = new Map();
  const registerProjectRun = (projectId, session, signal) => {
    const control = createProjectRunControl(projectId, session, signal);
    const controls = activeProjectRuns.get(projectId) ?? new Set();
    controls.add(control);
    activeProjectRuns.set(projectId, controls);
    return control;
  };
  const unregisterProjectRun = (control) => {
    const controls = activeProjectRuns.get(control.projectId);
    controls?.delete(control);
    if (controls?.size === 0) activeProjectRuns.delete(control.projectId);
  };
  const stopProjectRun = (control) => {
    if (control.stopped) return;
    control.stopped = true;
    control.signal(control.projectId);
  };
  const handleProjectExit = async (control, error) => {
    if (!PROJECT_LOCAL_EXIT_CODES.has(error?.code)) throw error;
    stopProjectRun(control);
    if (error.code !== 'SCREENPLAY_RUN_PAUSED') {
      await deregisterScreenplaySchedulerProject(workspace.workspaceRoot, control.projectId);
    }
    return null;
  };

  const {
    applyMergeReadyState,
    readMergeSnapshot,
    syncMergeReadiness
  } = createSchedulerMergeReadiness({ workspace, openProjectSession, partitionMaybeFault });

  const runEpisodePool = async (state, sessions, controls, onTicketSettled) => {
    const projects = [];
    for (const projectState of state.projects) {
      const session = sessions.get(projectState.projectId);
      const control = controls.get(projectState.projectId);
      if (control.stopped) {
        projects.push({
          ...projectState,
          session,
          control,
          pending: [],
          active: 0
        });
        continue;
      }
      const states = await control.track(readEpisodeExtractionStates(
        session.context.project.projectRoot,
        session.context.document
      ));
      const byEpisode = new Map(states.map((entry) => [entry.episodeIndex, entry]));
      const pending = session.context.document.episodes.flatMap(({ episodeIndex }) => {
        const episodeState = byEpisode.get(episodeIndex) ?? null;
        return episodeState === null
          || ['running', 'reconciling_outcome'].includes(episodeState.status)
          ? [{ episodeIndex, state: episodeState }]
          : [];
      });
      projects.push({
        ...projectState,
        session,
        control,
        pending,
        active: 0
      });
    }
    const active = new Set();
    let maximumActiveEpisodes = 0;
    let failure = null;
    let launchSequence = Math.max(
      state.sequence,
      ...projects.map(({ episodeLastGrantedSequence }) => episodeLastGrantedSequence)
    );
    const launch = (project, ticket) => {
      project.active += 1;
      project.session.activeEpisodes.add(ticket.episodeIndex);
      const operationId = ticket.state?.operationId
        ?? scheduledEpisodeOperationId(project.session.context.document, ticket.episodeIndex);
      let promise = withScreenplayPoolCapacity(workspace.workspaceRoot, {
        pool: 'episode',
        projectId: project.projectId,
        operationId,
        authorizeWait: async () => {
          const { project: sourceProject, document } = project.session.context;
          const blocks = await readMergeBlocks(sourceProject.projectRoot, document);
          await assertScreenplayRunWritable(sourceProject.projectRoot, document, blocks);
          if (ticket.state === null) await assertEpisodeQueueOpen(sourceProject.projectRoot, document, ticket.episodeIndex);
        }
      }, async () => {
        const { project: sourceProject, document } = project.session.context;
        const blocks = await readMergeBlocks(sourceProject.projectRoot, document);
        const admission = await admitScreenplayCall(sourceProject.projectRoot, document, blocks, {
          kind: 'episode', key: String(ticket.episodeIndex), operationId
        });
        return withScreenplayCallSettlement(
          sourceProject.projectRoot,
          document,
          blocks,
          admission,
          () => withEpisodeExtractionClaim(
            sourceProject.projectRoot,
            ticket.episodeIndex,
            operationId,
            () => extractEpisodeCandidates({
              projectRoot: sourceProject.projectRoot,
              projectId: project.projectId,
              document,
              episodeIndex: ticket.episodeIndex,
              operationId,
              runEpisodeSession,
              recoverOnly: ticket.state !== null,
              authorizeCategoryAttempt: async ({ startingEpisode }) => {
                await assertScreenplayCallActive(sourceProject.projectRoot, document, blocks, admission, { newWork: true });
                if (startingEpisode) await assertEpisodeQueueOpen(sourceProject.projectRoot, document, ticket.episodeIndex);
              },
              authorizeCompletion: () => assertScreenplayCallActive(
                sourceProject.projectRoot, document, blocks, admission
              ),
              commit: (commitOperation) => withScreenplayCallCommit(
                sourceProject.projectRoot, document, blocks, admission, commitOperation
              ),
              recordInvocationIdentity: (identity) => recordScreenplayCallIdentity(
                sourceProject.projectRoot, document, blocks, admission, identity
              )
            })
          )
        );
      });
      promise = project.control.track(promise).catch((error) => {
        if (error?.code === 'EPISODE_QUEUE_BLOCKED') { project.pending.unshift(ticket); return null; }
        return handleProjectExit(project.control, error);
      }).finally(() => {
        project.active -= 1;
        project.session.activeEpisodes.delete(ticket.episodeIndex);
        active.delete(promise);
        onTicketSettled(project.projectId);
      });
      active.add(promise);
      maximumActiveEpisodes = Math.max(maximumActiveEpisodes, active.size);
    };
    while (projects.some(({ pending, control }) => !control.stopped && pending.length > 0)
      || active.size > 0) {
      while (active.size < GLOBAL_EPISODE_TICKET_LIMIT) {
        for (const entry of projects.filter(entry => !entry.control.stopped && entry.pending.length > 0)) {
          const { project: sourceProject, document } = entry.session.context;
          const states = await readEpisodeExtractionStates(sourceProject.projectRoot, document);
          const unresolved = states.some(episodeHasUnresolvedFailure);
          entry.nextTicket = entry.pending.findIndex(ticket => {
            const current = states.find(state => state.episodeIndex === ticket.episodeIndex);
            ticket.state = current ?? null;
            return !unresolved || current?.session?.parentThreadId || episodeHasUnresolvedFailure(current);
          });
        }
        const project = projects.filter((entry) => (
          !entry.control.stopped
          && entry.pending.length > 0
          && entry.nextTicket >= 0
          && entry.active < entry.episodeTicketLimit
        )).sort((left, right) => (
          left.episodeLastGrantedSequence - right.episodeLastGrantedSequence
          || left.admissionSequence - right.admissionSequence
          || left.projectId.localeCompare(right.projectId)
        ))[0];
        if (!project) break;
        launchSequence += 1;
        project.episodeLastGrantedSequence = launchSequence;
        launch(project, project.pending.splice(project.nextTicket, 1)[0]);
      }
      if (active.size > 0) {
        try {
          await Promise.race(active);
        } catch (error) {
          failure = error;
          await Promise.allSettled(active);
          break;
        }
      } else break;
    }
    if (failure) throw failure;
    return Object.freeze({ maximumActiveEpisodes });
  };

  const runMergePool = async (
    state,
    sessions,
    controls,
    { episodeChanges, episodesFinished, initialSnapshots }
  ) => {
    const projects = state.projects.map((projectState) => ({
      ...projectState,
      session: sessions.get(projectState.projectId),
      control: controls.get(projectState.projectId),
      ready: null,
      active: false
    }));
    const refresh = (project, supplied = null) => project.control.track((async () => {
      if (project.control.stopped) {
        project.ready = null;
        return;
      }
      const snapshot = supplied ?? await readMergeSnapshot(project.session);
      if (project.control.stopped) {
        project.ready = null;
        return;
      }
      project.ready = await applyMergeReadyState(project, snapshot);
    })());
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
      let promise = withScreenplayPoolCapacity(workspace.workspaceRoot, {
        pool: 'merge',
        projectId: project.projectId,
        operationId,
        authorizeWait: async () => {
          const { project: sourceProject, document } = project.session.context;
          const blocks = await readMergeBlocks(sourceProject.projectRoot, document);
          await assertScreenplayRunWritable(sourceProject.projectRoot, document, blocks);
        }
      }, async () => {
        const { project: sourceProject, document } = project.session.context;
        const blocks = await readMergeBlocks(sourceProject.projectRoot, document);
        const admission = await admitScreenplayCall(sourceProject.projectRoot, document, blocks, {
          kind: 'merge', key: ready.blockId, operationId
        });
        return withScreenplayCallSettlement(
          sourceProject.projectRoot,
          document,
          blocks,
          admission,
          () => runMergeBlock({
            projectId: project.projectId,
            projectRoot: sourceProject.projectRoot,
            document,
            blockId: ready.blockId,
            operationId,
            expectedPredecessor: ready.predecessor,
            expectedRunFence: admission.runFence,
            runFence: admission.runFence,
            authorizeCompletion: () => assertScreenplayCallActive(
              sourceProject.projectRoot, document, blocks, admission
            ),
            commit: (commitOperation) => withScreenplayCallCommit(
              sourceProject.projectRoot, document, blocks, admission, commitOperation
            ),
            recordInvocationIdentity: (identity) => recordScreenplayCallIdentity(
              sourceProject.projectRoot, document, blocks, admission, identity
            ),
            authorizeNewWork: (workOperation) => withScreenplayNewWork(
              sourceProject.projectRoot, document, blocks, admission, workOperation
            ),
            acquireMergeClaim: (claimProjectRoot, binding) => withScreenplayNewWork(
              sourceProject.projectRoot,
              document,
              blocks,
              admission,
              () => acquireProjectMergeClaim(claimProjectRoot, binding)
            ),
            onCommitted: async () => {
              await clearMergeBlockReady(workspace.workspaceRoot, project.projectId, ready.blockId);
              project.mergeReady = null;
              await refresh(project);
            }
          })
        );
      });
      promise = project.control.track(promise).catch((error) => (
        handleProjectExit(project.control, error)
      )).finally(() => {
        project.active = false;
        active.delete(promise);
      });
      active.add(promise);
      maximumActiveMerges = Math.max(maximumActiveMerges, active.size);
    };
    while (true) {
      while (active.size < GLOBAL_AGENT_SESSION_LIMIT) {
        const project = projects.filter((entry) => (
          !entry.control.stopped && entry.ready !== null && !entry.active
        ))
          .sort((left, right) => (
            left.mergeReady.readySequence - right.mergeReady.readySequence
            || left.admissionSequence - right.admissionSequence
            || left.projectId.localeCompare(right.projectId)
          ))[0];
        if (!project) break;
        launch(project);
      }
      if (active.size === 0 && episodesFinished()) {
        for (const project of projects.filter(({ control }) => !control.stopped)) {
          await refresh(project);
        }
        if (projects.every(({ ready, control }) => control.stopped || ready === null)) break;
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
          if (project && !project.control.stopped && !project.active) await refresh(project);
        }
        if (episodesFinished()) {
          for (const project of projects.filter(({ active: isActive, control }) => (
            !control.stopped && !isActive
          ))) {
            if (!changedProjectIds.includes(project.projectId)) await refresh(project);
          }
        }
      }
    }
    if (failure) throw failure;
    return Object.freeze({ maximumActiveMerges });
  };

  const executeRun = async ({ projectId = null, operationId }) => withScreenplaySchedulerOwner(
    workspace.workspaceRoot,
    operationId,
    async () => {
      const schedulerOperation = await beginScreenplaySchedulerOperation(
        workspace.workspaceRoot,
        { operationId, projectId }
      );
      if (schedulerOperation.replayed) return schedulerOperation.result;
      const state = await readScreenplaySchedulerState(workspace.workspaceRoot);
      const selectedProjects = projectId === null
        ? state.projects
        : state.projects.filter((project) => project.projectId === projectId);
      if (projectId !== null && selectedProjects.length === 0) {
        fail('SCREENPLAY_SCHEDULER_PROJECT_NOT_ADMITTED', '项目尚未加入剧本调度');
      }
      const sessions = new Map();
      const controls = new Map();
      const episodeChanges = createEpisodeChanges();
      try {
        for (const projectState of selectedProjects) {
          if (projectState.admissionSequence <= (
            retiredProjectAdmissions.get(projectState.projectId) ?? -1
          )) {
            continue;
          }
          let session;
          try {
            session = await openProjectSession(projectState.projectId);
          } catch (error) {
            if (error?.code !== 'PROJECT_NOT_FOUND') throw error;
            await deregisterScreenplaySchedulerProject(
              workspace.workspaceRoot, projectState.projectId
            );
            if (projectId !== null) throw error;
            continue;
          }
          if (projectState.admissionSequence <= (
            retiredProjectAdmissions.get(projectState.projectId) ?? -1
          )) {
            await session.close();
            continue;
          }
          sessions.set(projectState.projectId, session);
          const control = registerProjectRun(
            projectState.projectId,
            session,
            (changedProjectId) => episodeChanges.signal(changedProjectId)
          );
          controls.set(projectState.projectId, control);
          const { project, document } = session.context;
          const { runState } = await control.track((async () => {
            const blocks = await readMergeBlocks(project.projectRoot, document);
            return {
              runState: await readScreenplayRun(project.projectRoot, document, blocks)
            };
          })());
          if (control.stopped || runState.lifecycle !== 'running') {
            sessions.delete(projectState.projectId);
            controls.delete(projectState.projectId);
            await control.close();
            unregisterProjectRun(control);
            if (['cancelled', 'completed'].includes(runState.lifecycle)) {
              await deregisterScreenplaySchedulerProject(
                workspace.workspaceRoot, projectState.projectId
              );
            }
            continue;
          }
        }
        const activeState = {
          ...state,
          projects: selectedProjects.filter(({ projectId: selectedProjectId }) => (
            sessions.has(selectedProjectId)
          ))
        };
        const initialSnapshots = new Map();
        for (const [projectId, session] of sessions) {
          const control = controls.get(projectId);
          initialSnapshots.set(
            projectId,
            control.stopped ? null : await control.track(readMergeSnapshot(session))
          );
        }
        let episodeFinished = false;
        const episodePromise = runEpisodePool(
          activeState,
          sessions,
          controls,
          (projectId) => episodeChanges.signal(projectId)
        ).finally(() => {
          episodeFinished = true;
          episodeChanges.signal();
        });
        const mergePromise = runMergePool(activeState, sessions, controls, {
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
        await Promise.all([...sessions].map(async ([selectedProjectId, session]) => {
          const control = controls.get(selectedProjectId);
          if (!control) {
            await session.close();
            return;
          }
          await control.waitForIdle();
          await control.close();
          unregisterProjectRun(control);
        }));
      }
    }
  );

  const requests = createSchedulerRequestQueue(executeRun);
  const quiesceProject = async (projectId) => {
    const state = await readScreenplaySchedulerState(workspace.workspaceRoot);
    const admitted = state.projects.find((project) => project.projectId === projectId);
    if (admitted) {
      retiredProjectAdmissions.set(projectId, Math.max(
        retiredProjectAdmissions.get(projectId) ?? -1,
        admitted.admissionSequence
      ));
    }
    const controls = [...(activeProjectRuns.get(projectId) ?? [])];
    for (const control of controls) stopProjectRun(control);
    await Promise.all(controls.map(async (control) => {
      await control.waitForIdle();
      await control.close();
      unregisterProjectRun(control);
    }));
    await deregisterScreenplaySchedulerProject(workspace.workspaceRoot, projectId);
    return Object.freeze({ projectId, quiesced: true });
  };

  return Object.freeze({ quiesceProject, run: requests.run, queuedFor: requests.queuedFor, syncMergeReadiness });
};
