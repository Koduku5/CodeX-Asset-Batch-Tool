export const createCodexRuntimeActivityOracle = ({
  projectIndex,
  projectExecutionCoordinator
} = {}) => {
  if (!projectIndex || typeof projectIndex.scanResolvedProjects !== 'function'
    || !projectExecutionCoordinator
    || typeof projectExecutionCoordinator.isProjectBusy !== 'function') {
    throw new TypeError('Codex runtime activity oracle dependencies are invalid');
  }
  return async () => {
    const projects = await projectIndex.scanResolvedProjects();
    for (const project of projects) {
      if (project.metadata.storageMode !== 'isolated-project'
        || project.metadata.availability !== 'available') continue;
      if (await projectExecutionCoordinator.isProjectBusy(project.metadata.projectId)) return true;
    }
    return false;
  };
};
