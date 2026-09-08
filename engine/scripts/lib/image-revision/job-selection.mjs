import { MAX_IMAGE_REVISION_ATTEMPTS, REVISION_BATCH_ID_PATTERN } from "./constants.mjs";
import {
  ACTIVE_REVISION_STATUSES,
  assertProgressMatchesQueueItem,
} from "./progress-contracts.mjs";

export const selectImageRevisionJob = ({ queue, progress, batchId = "" }) => {
  if (batchId && !REVISION_BATCH_ID_PATTERN.test(batchId)) {
    throw new Error(`返修 batchId 无效：${batchId}`);
  }
  const itemById = new Map(queue.items.map((item) => [item.imageId, item]));
  const active = [];
  for (const [imageId, state] of Object.entries(progress.items)) {
    const item = itemById.get(imageId);
    if (!item) throw new Error(`图片返修进度引用了队列外任务：${imageId}`);
    assertProgressMatchesQueueItem(state, item);
    if (item.executionSnapshot?.backend === 'api') continue;
    if (ACTIVE_REVISION_STATUSES.includes(state.status)) active.push({ item, state });
  }
  const scoped = batchId
    ? queue.items.filter((item) => item.batchId === batchId)
    : queue.items;
  let selected = null;
  let completed = 0;
  let failedAfterRetry = 0;
  let retryableFailed = 0;
  let pending = 0;
  let preparing = 0;
  let preparationFailed = 0;
  for (const item of scoped) {
    if (item.executionSnapshot?.backend === 'api') continue;
    const state = progress.items[item.imageId];
    assertProgressMatchesQueueItem(state, item);
    if (state?.status === "completed") {
      completed += 1;
      continue;
    }
    if (state?.status === "failed") {
      if (state.attempts >= MAX_IMAGE_REVISION_ATTEMPTS || state.terminal) {
        failedAfterRetry += 1;
        continue;
      }
      retryableFailed += 1;
      if (!selected) selected = { item, prior: state };
      continue;
    }
    if (ACTIVE_REVISION_STATUSES.includes(state?.status)) continue;
    if (item.operation === "prompt_redraw" && item.preparation?.status !== "ready") {
      if (item.preparation?.status === "preparation_failed") preparationFailed += 1;
      else preparing += 1;
      continue;
    }
    pending += 1;
    if (!selected) selected = { item, prior: null };
  }
  return {
    active: active[0] ?? null,
    activeItems: active,
    selected,
    summary: {
      total: scoped.length,
      completed,
      failedAfterRetry,
      retryableFailed,
      pending,
      preparing,
      preparationFailed,
      active: active.filter(({ item }) => !batchId || item.batchId === batchId).length,
      batchId: batchId || undefined,
    },
  };
};
