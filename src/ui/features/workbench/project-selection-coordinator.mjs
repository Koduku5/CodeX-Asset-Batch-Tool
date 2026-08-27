export const projectIsSelectable = (project) => project?.availability === 'available';

const LEGACY_SELECTION_BLOCK = Object.freeze({
  label: '旧版项目，不受 1.3.0 支持',
  message: '旧版项目不受 1.3.0 支持，请新建项目并重新注册外部资产表'
});
const UNAVAILABLE_SELECTION_BLOCK = Object.freeze({
  label: '项目当前不可用',
  message: '项目当前不可用，请检查项目目录后刷新项目列表'
});
const MISSING_SELECTION_BLOCK = Object.freeze({
  label: '项目已不在当前列表',
  message: '项目已不在当前列表，请刷新项目列表'
});

export const projectSelectionBlock = (project) => {
  if (projectIsSelectable(project)) return null;
  if (!project) return MISSING_SELECTION_BLOCK;
  return project.availability === 'legacy-unsupported'
    ? LEGACY_SELECTION_BLOCK
    : UNAVAILABLE_SELECTION_BLOCK;
};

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
