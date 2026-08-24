import path from "node:path";

import { withImagegenPoolTransaction } from "../imagegen-pool-transaction.mjs";

export const withPoolTransaction = async ({ paths, executionId, slot, operation }) => (
  withImagegenPoolTransaction({
    lockPath: paths.queueMutationLockPath,
    lock: {
      kind: "image_revision_pool_mutation",
      key: `${executionId}:slot-${slot}`,
      leaseMode: "transient",
    },
    operation,
    acquireTimeoutMessage: "图库任务池短事务获取超时",
    releaseTimeoutMessage: "图库任务池短事务释放超时",
  })
);

export const isActive = (state) => ["claim_pending", "generating"].includes(state?.status);

const isSlotClaim = (state, executionId, slot) => (
  state?.status === "generating"
  && state.workerExecutionId === executionId
  && state.workerSlot === slot
  && typeof state.workerReceiptNonce === "string"
);

export const findSlotClaim = (progress, executionId, slot) => {
  let match = null;
  for (const [imageId, state] of Object.entries(progress.items)) {
    if (!isSlotClaim(state, executionId, slot)) continue;
    if (match) throw new Error(`图库槽位 ${slot} 同时持有多个 claim`);
    match = { imageId, state };
  }
  return match;
};

export const claimPaths = (paths, nonce) => {
  const claimRoot = path.join(paths.revisionCacheDir, "claims", nonce);
  return {
    ...paths,
    claimRoot,
    workerReceiptPath: path.join(claimRoot, "worker-receipt.json"),
    promptEvidencePath: path.join(claimRoot, "prompt-evidence.json"),
  };
};
