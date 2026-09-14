import { createScreenplaySchedulerCoordinator } from './scheduler-coordinator.mjs';


export const createScreenplayAnalysisExecutionController = ({
  workspace,
  withFrozenProjectSource,
  promptedEpisodeSession,
  categoryPipelines = true,
  episodeMaybeFault
}) => {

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
    categoryPipelines,
    episodeMaybeFault
  });

  return Object.freeze({ schedulerCoordinator });
};
