export const projectIsSelectable = (project) => project?.availability === 'available';

export const firstSelectableProjectId = (projects) => (
  projects.find(projectIsSelectable)?.projectId ?? null
);

export const resolveSelectableProjectId = (projects, requestedProjectId) => {
  if (requestedProjectId && projects.some((project) => (
    project.projectId === requestedProjectId && projectIsSelectable(project)
  ))) {
    return requestedProjectId;
  }
  return firstSelectableProjectId(projects);
};

export function createProjectSelectionCoordinator({ selectProject }) {
  let selectedProjectId = null;
  let selectionRevision = 0;
  let desiredProjectId = null;
  let running = null;

  const drain = async () => {
    let changed = false;
    while (desiredProjectId !== selectedProjectId) {
      const targetProjectId = desiredProjectId;
      try {
        const result = await selectProject({ projectId: targetProjectId, expectedRevision: selectionRevision });
        selectedProjectId = result.projectId;
        selectionRevision = result.selectionRevision;
        changed = true;
      } catch (error) {
        if (targetProjectId !== desiredProjectId) continue;
        return { projectId: selectedProjectId, selectionRevision, changed, error };
      }
    }
    return { projectId: selectedProjectId, selectionRevision, changed, error: null };
  };

  return Object.freeze({
    synchronize(projectId, revision) {
      if (running) return;
      selectedProjectId = projectId;
      selectionRevision = revision;
    },
    isRunning: () => running !== null,
    request(projectId) {
      desiredProjectId = projectId;
      if (!running) {
        let settled;
        settled = drain().finally(() => {
          if (running === settled) running = null;
        });
        running = settled;
      }
      return running;
    },
  });
}
