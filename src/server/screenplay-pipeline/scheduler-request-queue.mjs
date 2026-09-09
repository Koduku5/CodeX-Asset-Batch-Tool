import { fail } from './contracts.mjs';
import { episodeOperationIdIsValid } from './episode-extraction-contracts.mjs';

// Queue only this coordinator's requests. Each request still acquires the
// existing cross-process owner and completes/drains before its successor.
export const createSchedulerRequestQueue = (execute) => {
  const pending = new Map();
  let tail = Promise.resolve();
  const run = ({ projectId = null, operationId }) => {
    if (!episodeOperationIdIsValid(operationId)) fail('INVALID_OPERATION_ID', 'operationId 格式无效');
    const existing = pending.get(operationId);
    if (existing) {
      if (existing.projectId !== projectId) fail('SCREENPLAY_SCHEDULER_OPERATION_CONFLICT', 'operation 已绑定其他调度请求');
      return existing.promise;
    }
    const entry = { projectId, queued: true, promise: null };
    const promise = tail.then(async () => {
      entry.queued = false;
      return execute({ projectId, operationId });
    }).finally(() => {
      if (pending.get(operationId) === entry) pending.delete(operationId);
    });
    entry.promise = promise;
    pending.set(operationId, entry);
    // Observe failures without changing the requesting caller's rejection.
    tail = promise.catch(() => undefined);
    return promise;
  };
  return Object.freeze({ run, queuedFor: (projectId) => [...pending.values()]
    .some((entry) => entry.queued && (entry.projectId === null || entry.projectId === projectId)) });
};
