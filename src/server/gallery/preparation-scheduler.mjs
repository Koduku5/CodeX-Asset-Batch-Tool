export const createProjectPreparationScheduler = () => {
  const projects = new Map();

  const drain = (projectId, state) => {
    while (state.active < state.limit && state.pending.length) {
      const next = state.pending.shift();
      state.active += 1;
      void Promise.resolve().then(next.run).finally(() => {
        state.active -= 1;
        next.resolve();
        drain(projectId, state);
        if (!state.active && !state.pending.length) projects.delete(projectId);
      });
    }
  };

  const schedule = ({ projectId, concurrency, run }) => new Promise((resolve) => {
    const state = projects.get(projectId) ?? { active: 0, pending: [], limit: concurrency };
    state.limit = concurrency;
    state.pending.push({ run, resolve });
    projects.set(projectId, state);
    drain(projectId, state);
  });

  return Object.freeze({ schedule });
};
