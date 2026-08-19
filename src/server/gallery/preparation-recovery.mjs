const statusFingerprint = (status) => [
  status.updatedAt,
  status.pending,
  status.active,
  status.completed,
  status.failed,
  status.total
].join('\0');

export function createPromptPreparationRecovery({
  resolveProject,
  readQueue,
  scheduleItems
} = {}) {
  if (typeof resolveProject !== 'function'
    || typeof readQueue !== 'function'
    || typeof scheduleItems !== 'function') {
    throw new TypeError('Prompt preparation recovery dependencies must be functions');
  }

  const recoveredByProject = new Map();
  const scansByProjectRoot = new Map();

  const cacheFor = (projectId) => {
    const existing = recoveredByProject.get(projectId);
    if (existing) return existing;
    const created = new Map();
    recoveredByProject.set(projectId, created);
    return created;
  };

  const invalidate = ({ projectId, batchId, rootIdentity = null }) => {
    const cache = recoveredByProject.get(projectId);
    const recovered = cache?.get(batchId);
    if (!recovered || (rootIdentity && recovered.rootIdentity !== rootIdentity)) return;
    cache.delete(batchId);
    if (!cache.size) recoveredByProject.delete(projectId);
  };

  const resume = async ({ projectId, statuses, completeSnapshot = false }) => {
    if (!Array.isArray(statuses)) throw new TypeError('statuses must be an array');
    const preparing = statuses.filter((status) => status?.status === 'preparing');
    const existingCache = recoveredByProject.get(projectId);
    if (existingCache) {
      const preparingIds = new Set(preparing.map((status) => status.batchId));
      if (completeSnapshot) {
        for (const batchId of existingCache.keys()) {
          if (!preparingIds.has(batchId)) existingCache.delete(batchId);
        }
      } else {
        for (const status of statuses) {
          if (status?.status !== 'preparing') existingCache.delete(status?.batchId);
        }
      }
      if (!existingCache.size) recoveredByProject.delete(projectId);
    }
    if (!preparing.length) return;

    const project = await resolveProject(projectId);
    const cache = cacheFor(projectId);
    const needsRecovery = () => preparing.filter((status) => {
      const recovered = cache.get(status.batchId);
      return recovered?.rootIdentity !== project.rootIdentity
        || recovered.fingerprint !== statusFingerprint(status);
    });
    const scanKey = `${projectId}\0${project.rootIdentity}`;
    let pending = needsRecovery();

    while (pending.length) {
      const activeScan = scansByProjectRoot.get(scanKey);
      if (activeScan) {
        await activeScan;
        pending = needsRecovery();
        continue;
      }

      const scanStatuses = pending;
      const scan = (async () => {
        const queue = await readQueue(project);
        for (const status of scanStatuses) {
          cache.set(status.batchId, {
            rootIdentity: project.rootIdentity,
            fingerprint: statusFingerprint(status)
          });
        }
        try {
          await scheduleItems({
            projectId,
            project,
            queue,
            batchIds: new Set(scanStatuses.map((status) => status.batchId))
          });
        } catch (error) {
          for (const status of scanStatuses) {
            invalidate({ projectId, batchId: status.batchId, rootIdentity: project.rootIdentity });
          }
          throw error;
        }
      })();
      scansByProjectRoot.set(scanKey, scan);
      try {
        await scan;
      } finally {
        if (scansByProjectRoot.get(scanKey) === scan) scansByProjectRoot.delete(scanKey);
      }
      pending = needsRecovery();
    }
  };

  return Object.freeze({ invalidate, resume });
}
