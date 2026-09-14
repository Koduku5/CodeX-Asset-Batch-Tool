import { fail } from './contracts.mjs';
import { CATEGORY_PIPELINE_MODE, runCategoryPipelines } from './category-pipeline.mjs';
import { assessCompletedDirectory } from './directory-importance-service.mjs';
import { readEpisodeExtractionStates } from './episode-extraction-state.mjs';
import {
  admitScreenplayCall,
  assertScreenplayCallActive,
  assertScreenplayRunWritable,
  readScreenplayRun,
  recordScreenplayCallIdentity,
  withScreenplayCallCommit,
  withScreenplayCallSettlement
} from './run-control.mjs';
import {
  beginScreenplaySchedulerOperation,
  completeScreenplaySchedulerOperation,
  deregisterScreenplaySchedulerProject,
  readScreenplaySchedulerState,
  withScreenplayPoolCapacity,
  withScreenplaySchedulerOwner
} from './scheduler-state.mjs';
import { createSchedulerRequestQueue } from './scheduler-request-queue.mjs';
import {
  createEpisodeChanges,
  createProjectRunControl,
  PROJECT_LOCAL_EXIT_CODES
} from './scheduler-coordinator-support.mjs';

export const createScreenplaySchedulerCoordinator = ({
  workspace,
  openProjectSession,
  runEpisodeSession,
  categoryPipelines = true,
  episodeMaybeFault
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
            const blocks = [];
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
        const laneProjects = [], legacyProjects = [];
        for (const entry of activeState.projects) {
          const { project, document } = sessions.get(entry.projectId).context;
          const states = await readEpisodeExtractionStates(project.projectRoot, document);
          ((states.length === 0 && categoryPipelines || states.length > 0 && states.every(item => item.executionMode === CATEGORY_PIPELINE_MODE)) ? laneProjects : legacyProjects).push(entry);
        }
        if (legacyProjects.length) fail('SCREENPLAY_LEGACY_ANALYSIS_RETIRED',
          '旧单集主会话执行流程已退役，已有结果保留可读；未完成旧分析不能继续派发，请在确认保留资料后重新分析。');
        const laneRuns = laneProjects.map(entry => {
          const control = controls.get(entry.projectId);
          const { project, document } = sessions.get(entry.projectId).context;
          return control.track(withScreenplayPoolCapacity(workspace.workspaceRoot, {
            pool: 'episode', projectId: entry.projectId, operationId,
            authorizeWait: () => assertScreenplayRunWritable(project.projectRoot, document, [])
          }, async () => {
            const admission = await admitScreenplayCall(project.projectRoot, document, [], {
              kind: 'episode', key: 'category-pipelines', operationId
            });
            return withScreenplayCallSettlement(project.projectRoot, document, [], admission, () => runCategoryPipelines({
              projectRoot: project.projectRoot, projectId: entry.projectId, document, runEpisodeSession, maybeFault: episodeMaybeFault,
              authorize: () => assertScreenplayCallActive(project.projectRoot, document, [], admission, { newWork: true }),
              commit: operation => withScreenplayCallCommit(project.projectRoot, document, [], admission, operation),
              recordInvocationIdentity: identity => recordScreenplayCallIdentity(project.projectRoot, document, [], admission, identity)
            }));
          })).catch(error => handleProjectExit(control, error));
        });
        const outcomes = await Promise.allSettled(laneRuns);
        const failure = outcomes.find(result => result.status === 'rejected');
        if (failure) throw failure.reason;
        for (const [id, session] of sessions) {
          const control = controls.get(id);
          if (!control.stopped) await control.track(assessCompletedDirectory({ ...session.context, runEpisodeSession }));
        }
        return completeScreenplaySchedulerOperation(workspace.workspaceRoot, operationId, {
          operationId, maximumActiveEpisodes: 0, maximumActiveMerges: 0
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

  return Object.freeze({ quiesceProject, run: requests.run, queuedFor: requests.queuedFor });
};
