import { MAX_IMAGE_REVISION_ATTEMPTS, REVISION_BATCH_ID_PATTERN } from "./constants.mjs";
import { getImageRevisionPaths } from "./paths.mjs";
import { readImageRevisionProgress } from "./progress-contracts.mjs";
import { readImageRevisionQueue } from "./queue-store.mjs";

export const getImageRevisionBatchStatus = async ({ skillRoot, batchId }) => {
  if (!REVISION_BATCH_ID_PATTERN.test(batchId)) throw new Error(`返修 batchId 无效：${batchId}`);
  const paths = getImageRevisionPaths(skillRoot);
  const [queue, progress] = await Promise.all([
    readImageRevisionQueue(paths),
    readImageRevisionProgress(paths),
  ]);
  const queued = queue.items.filter((item) => item.batchId === batchId);
  if (!queued.length) throw new Error(`图片返修批次不存在：${batchId}`);
  const counts = {
    pending: 0,
    claimPending: 0,
    generating: 0,
    completed: 0,
    retryableFailed: 0,
    terminalFailed: 0,
  };
  const items = queued.map((item) => {
    const state = progress.items[item.imageId];
    let status = state?.status ?? "pending";
    if (status === "failed") {
      status = state.terminal || state.attempts >= MAX_IMAGE_REVISION_ATTEMPTS
        ? "terminalFailed"
        : "retryableFailed";
    } else if (status === "claim_pending") {
      status = "claimPending";
    }
    counts[status] += 1;
    return {
      imageId: item.imageId,
      parentImageId: item.parentImageId,
      status,
      attempts: state?.attempts ?? 0,
      error: state?.error ?? "",
    };
  });
  const done = counts.completed + counts.terminalFailed === queued.length;
  const active = counts.claimPending + counts.generating > 0;
  return {
    version: 1,
    batchId,
    status: active
      ? "active"
      : done
        ? (counts.terminalFailed ? "completed_with_failures" : "completed")
        : "queued",
    done,
    total: queued.length,
    counts,
    items,
  };
};

