export const API_BATCH_ACTIVE_STATUSES = new Set(['starting', 'running', 'stopping']);
export const API_BATCH_TERMINAL_STATUSES = new Set(['succeeded', 'failed']);

const JOB_ID_PATTERN = /^api-batch-[A-Za-z0-9-]{1,100}$/u;

/**
 * @typedef {{
 *   projectId: string,
 *   status: string,
 *   jobId: string | null,
 *   log?: { text?: string, [key: string]: any },
 *   [key: string]: any
 * }} ApiBatchStatus
 */

/**
 * @param {ApiBatchStatus} status
 * @param {{ projectId: string, watchedJobId?: string | null }} options
 */
export function classifyApiBatchStatus(status, { projectId, watchedJobId = null }) {
  if (!status || typeof status !== 'object' || Array.isArray(status)
    || status.projectId !== projectId) {
    throw new Error('任务状态回执与当前项目不一致');
  }

  if (status.status === 'idle') {
    if (status.jobId !== null) throw new Error('空闲任务状态回执无效');
    return Object.freeze({ phase: 'idle', relationship: 'idle', status });
  }

  const active = API_BATCH_ACTIVE_STATUSES.has(status.status);
  const terminal = API_BATCH_TERMINAL_STATUSES.has(status.status);
  if ((!active && !terminal) || !JOB_ID_PATTERN.test(String(status.jobId ?? ''))) {
    throw new Error('任务状态回执无效');
  }

  return Object.freeze({
    phase: active ? 'active' : 'terminal',
    relationship: watchedJobId && status.jobId !== watchedJobId ? 'superseded' : 'current',
    status,
  });
}

/**
 * @param {Record<string, any> | null | undefined} previous
 * @param {string} [message]
 */
export function interruptedApiBatchStatus(previous, message = '任务状态自动跟踪已中断') {
  const source = previous && typeof previous === 'object' && !Array.isArray(previous) ? previous : {};
  return {
    ...source,
    status: 'interrupted',
    log: {
      ...(source.log && typeof source.log === 'object' ? source.log : {}),
      text: String(message),
    },
  };
}
