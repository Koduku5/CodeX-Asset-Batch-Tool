export const createProjectRunControl = (projectId, session, signal) => {
  let closePromise = null;
  const idleWaiters = new Set();
  const control = {
    projectId, session, signal, stopped: false, active: new Set(),
    close() { closePromise ??= session.close(); return closePromise; }
  };
  control.track = promise => {
    control.active.add(promise);
    promise.finally(() => {
      control.active.delete(promise);
      if (control.active.size === 0) {
        for (const resolve of idleWaiters) resolve();
        idleWaiters.clear();
      }
    }).catch(() => undefined);
    return promise;
  };
  control.waitForIdle = async () => {
    while (control.active.size > 0) await new Promise(resolve => { idleWaiters.add(resolve); });
  };
  return control;
};

export const scheduledEpisodeOperationId = (document, episodeIndex) => (
  `scheduler-${document.sourceFingerprint.slice(0, 16)}-episode-${episodeIndex}`
);

export const PROJECT_LOCAL_EXIT_CODES = new Set([
  'PROJECT_NOT_FOUND',
  'SCREENPLAY_RUN_CANCELLED',
  'SCREENPLAY_RUN_COMPLETED',
  'SCREENPLAY_RUN_FENCE_RETIRED',
  'SCREENPLAY_RUN_PAUSED'
]);

export const createEpisodeChanges = () => {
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
