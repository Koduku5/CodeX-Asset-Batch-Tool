const unavailable = (project) => ({ project, available: false, snapshot: null });

const readCard = async (projectIndex, readSnapshot, project) => {
  if (project.metadata.availability !== 'available') return unavailable(project);
  try {
    if (!await projectIndex.verifyProjectResolution(project)) return unavailable(project);
    const snapshot = await readSnapshot(project);
    if (!await projectIndex.verifyProjectResolution(project)) return unavailable(project);
    return { project, available: true, snapshot };
  } catch {
    return unavailable(project);
  }
};

export const readProjectCardSnapshots = async ({ projectIndex, readSnapshot }) => {
  const projects = await projectIndex.scanResolvedProjects();
  const cards = await Promise.all(projects.map((project) => readCard(projectIndex, readSnapshot, project)));
  const readProjects = cards.filter(({ available }) => available).map(({ project }) => project);
  let stable;
  try {
    stable = await projectIndex.verifyProjectResolutions(readProjects);
  } catch {
    return cards.map(({ project }) => unavailable(project));
  }
  let verifiedIndex = 0;
  return cards.map((card) => (
    !card.available || stable[verifiedIndex++] ? card : unavailable(card.project)
  ));
};
