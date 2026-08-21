import { getBuiltinGenerationQuotaState } from '../../../engine/scripts/lib/pipeline_runtime.mjs';

const isObject = (value) => value && typeof value === 'object' && !Array.isArray(value);
const cleanText = (value, maxLength = 160) => typeof value === 'string'
  ? value.replace(/[\r\n\t]+/g, ' ').trim().slice(0, maxLength) : '';
const safeTime = (value) => Number.isFinite(value) && value > 0 ? new Date(value).toISOString() : null;
const validLockBase = (value) => isObject(value)
  && value.protocolVersion === 2
  && value.leaseMode === 'durable'
  && cleanText(value.key, 128)
  && cleanText(value.token, 128)
  && Number.isSafeInteger(value.processId) && value.processId > 0
  && cleanText(value.host, 256)
  && Number.isFinite(Date.parse(value.createdAt))
  && Number.isFinite(Date.parse(value.updatedAt));

const itemTask = (item, key, backend, startedAt) => {
  const identity = cleanText(item?.sourceRelativePath, 128)
    || [cleanText(item?.assetId, 64), cleanText(item?.assetName, 96)].filter(Boolean).join(' ');
  return {
    taskId: key,
    label: identity || key,
    assetId: cleanText(item?.assetId, 64) || null,
    assetName: cleanText(item?.assetName, 96) || null,
    sheetName: cleanText(item?.sheetName, 32) || null,
    backend,
    startedAt: safeTime(Date.parse(startedAt || '')),
    progress: { mode: 'indeterminate' }
  };
};

export const taskFromImageLock = (lock, queue) => {
  if (!validLockBase(lock) || !['image_generation', 'image_generation_batch'].includes(lock.kind)) return null;
  const key = cleanText(lock.key, 128);
  const item = Array.isArray(queue?.items) ? queue.items.find((candidate) => cleanText(candidate?.key, 128) === key) : null;
  const backend = lock.kind === 'image_generation' ? 'builtin' : 'api';
  return itemTask(item, key, backend, lock.createdAt || lock.updatedAt);
};

export const statusCounts = (queue, progress, kind, warnings) => {
  if (!isObject(queue) || !Array.isArray(queue.items) || !isObject(progress) || !isObject(progress.items)) {
    if (queue !== null || progress !== null) warnings.push(`BATCH_UNAVAILABLE:${kind}`);
    return { scope: kind, operation: null, mode: 'none', integrity: 'status-only', counts: { known: false }, activeTask: null, backend: 'none', backendCounts: {} };
  }
  let reportItems = queue.items;
  let quotaPending = null;
  if (kind === 'main'
    && queue.version === 5
    && Array.isArray(queue.activeScope?.itemKeys)
    && isObject(queue.builtinPromptBatch)) {
    const itemByKey = new Map(queue.items.map((item) => [cleanText(item?.key, 128), item]));
    const activeScopeKeys = new Set(queue.activeScope.itemKeys.map((key) => cleanText(key, 128)));
    if (activeScopeKeys.size !== queue.activeScope.itemKeys.length
      || [...activeScopeKeys].some((key) => !key || !itemByKey.has(key))) {
      warnings.push(`BATCH_SCOPE_INVALID:${kind}`);
    } else {
      const quota = getBuiltinGenerationQuotaState(
        queue.builtinPromptBatch,
        progress.items,
        activeScopeKeys
      );
      if (quota.generationLimit === 0) {
        reportItems = [...activeScopeKeys].map((key) => itemByKey.get(key));
      } else {
        reportItems = [...quota.claimedKeys].map((key) => itemByKey.get(key)).filter(Boolean);
        quotaPending = Math.max(
          0,
          Math.min(quota.generationLimit, activeScopeKeys.size) - reportItems.length
        );
      }
    }
  }
  const total = quotaPending === null ? reportItems.length : reportItems.length + quotaPending;
  const counts = { known: true, total, completed: 0, active: 0, retryable: 0, failed: 0, pending: quotaPending ?? 0, finished: 0 };
  const active = [];
  const backendCounts = {};
  for (const item of reportItems) {
    const key = cleanText(item?.key, 128);
    if (!key) { counts.known = false; continue; }
    const state = progress.items[key];
    const status = ['claim_pending', 'pause_pending'].includes(cleanText(state?.transition, 32).toLowerCase())
      ? 'generating' : cleanText(state?.status, 32).toLowerCase();
    const backend = cleanText(state?.backend, 32) || (kind === 'directory-redraw' ? 'api' : 'unknown');
    backendCounts[backend] = (backendCounts[backend] || 0) + 1;
    if (status === 'completed') counts.completed += 1;
    else if (status === 'failed' && state?.terminal === true) counts.failed += 1;
    else if (status === 'failed') counts.retryable += 1;
    else if (status === 'generating') {
      counts.active += 1;
      active.push({
        ...itemTask(item, key, backend, state?.startedAt || state?.updatedAt),
        remoteStatus: cleanText(state?.remoteStatus, 48) || null,
        queuePosition: Number.isInteger(state?.queuePosition) ? state.queuePosition : null
      });
    } else counts.pending += 1;
  }
  counts.finished = counts.completed + counts.failed;
  if (!counts.known) warnings.push(`BATCH_INVALID_ITEM:${kind}`);
  if (active.length > 1) {
    warnings.push(`MULTIPLE_ACTIVE_TASKS:${kind}`);
    return { scope: kind, operation: cleanText(queue.operation, 32) || null, mode: 'warning', integrity: 'status-only', counts, activeTask: null, backend: 'multiple', backendCounts };
  }
  if (active.length === 1) {
    return { scope: kind, operation: cleanText(queue.operation, 32) || null, mode: 'active', integrity: 'status-only', counts, backend: active[0].backend, backendCounts, activeTask: active[0] };
  }
  const done = counts.total > 0 && counts.finished >= counts.total;
  return { scope: kind, operation: cleanText(queue.operation, 32) || null, mode: done ? (counts.failed ? 'warning' : 'complete') : 'idle', integrity: 'status-only', counts, activeTask: null, backend: 'none', backendCounts };
};
