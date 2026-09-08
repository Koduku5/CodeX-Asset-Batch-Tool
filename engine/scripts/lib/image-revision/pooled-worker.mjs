import { withDerivationClaimAdmission } from './derivation-batch-store.mjs';
import {
  classifyTransientPipelineLockOwner,
  cleanText,
  readValidatedPngInfo,
  readPipelineLock,
  writeJsonAtomic,
} from "../pipeline_runtime.mjs";
import { IMAGEGEN_PROMPT_EVIDENCE_VERSION } from "../imagegen-prompt-evidence.mjs";
import {
  ClaimFenceContractError,
  assertClaimFenceV1,
  normalizeClaimFenceV1,
} from "../imagegen-claim-contract.mjs";
import { makeImagegenExecScript } from "../imagegen-exec-script.mjs";
import { readImagegenPoolConfig } from "../imagegen-pool-config.mjs";
import { MAX_IMAGE_REVISION_ATTEMPTS } from "./constants.mjs";
import {
  assertRevisionOutputAbsent,
  assertRevisionSourceUnchanged,
  ensureRevisionOutputParent,
} from "./file-contracts.mjs";
import { makeImageRevisionWorkerJob } from "./claim-runtime.mjs";
import {
  assertProgressMatchesQueueItem,
  readImageRevisionProgress,
} from "./progress-contracts.mjs";
import { WORKER_RECEIPT_NONCE_PATTERN } from "./receipt-contracts.mjs";
import {
  getImageRevisionPaths,
  resolveRevisionOutputPath,
  resolveRevisionSourcePath,
} from "./paths.mjs";
import { readImageRevisionQueue } from "./queue-store.mjs";
import { createPooledImageRevisionSettlement } from "./pooled-worker-settlement.mjs";
import {
  claimPaths,
  findSlotClaim,
  isActive,
  withPoolTransaction,
} from "./pooled-worker-runtime.mjs";

const DERIVATION_CONCURRENCY = 4;
const DERIVATION_OPERATIONS = new Set(["derivation", "derivation_revision"]);

const laneForItem = (item) => DERIVATION_OPERATIONS.has(item?.operation)
  ? "derivation"
  : "revision";

const laneForBatch = (queue, batchId) => {
  const items = queue.items.filter((item) => item.batchId === batchId);
  if (!items.length) throw new Error("图库批次不存在");
  const lanes = new Set(items.map(laneForItem));
  if (lanes.size !== 1) throw new Error("图库批次混用了返修与衍生任务");
  return [...lanes][0];
};

const laneRuntime = async ({ paths, queue, batchId, fallbackConcurrency }) => {
  const lane = laneForBatch(queue, batchId);
  if (lane === "derivation") {
    return {
      lane,
      configuredConcurrency: DERIVATION_CONCURRENCY,
      poolStatePath: paths.derivationPoolStatePath,
      poolStateOptions: { preserveEffectiveOnIncrease: true },
    };
  }
  return {
    lane,
    configuredConcurrency: (await readImagegenPoolConfig(
      paths.poolConfigPath,
      fallbackConcurrency,
    )).configuredConcurrency,
    poolStatePath: paths.poolStatePath,
    poolStateOptions: undefined,
  };
};

const activeCountForLane = (queue, progress, lane) => {
  const itemByImageId = new Map(queue.items.map((item) => [item.imageId, item]));
  return Object.entries(progress.items).filter(([imageId, state]) => (
    isActive(state) && laneForItem(itemByImageId.get(imageId)) === lane
  )).length;
};

export { recoverPooledImageRevisionBatch } from "./pooled-recovery.mjs";

const failFenceScope = (message, details = {}) => {
  throw new ClaimFenceContractError("CLAIM_FENCE_SCOPE_MISMATCH", message, { details });
};

const globalSchedulerRequired = () => {
  const error = new Error("Gallery ImageGen claim 必须由账号级全局 scheduler 授权");
  error.code = "GLOBAL_SCHEDULER_REQUIRED";
  error.deterministicPreAdmission = true;
  error.outcomeUnknown = false;
  throw error;
};

// Claim authority is an object identity issued by this module, never a
// caller-controlled boolean.  The closure-bound methods below also fix
// account-owned settlement semantics so project-local AIMD cannot be toggled
// back on through a forged options object.
const coordinatorCapabilities = new WeakSet();

const requireCoordinatorCapability = (capability) => {
  if (!capability || !coordinatorCapabilities.has(capability)) {
    globalSchedulerRequired();
  }
};

const canonicalLane = (lane) => lane === "derivation"
  ? "gallery-derivation"
  : "gallery-revision";

const normalizeRequiredClaimFence = (options, expectedLane = null) => {
  const fence = normalizeClaimFenceV1(options?.claimFence);
  if (expectedLane !== null && fence.lane !== expectedLane) {
    failFenceScope("Claim fence lane 与图库 pooled-worker lane 不一致", {
      expectedLane,
      observedLane: fence.lane,
    });
  }
  if (fence.executionId !== options.executionId || fence.slot !== options.slot) {
    failFenceScope("Claim fence 与图库 pooled-worker execution/slot 不一致", {
      expectedExecutionId: options.executionId,
      expectedSlot: options.slot,
      observedExecutionId: fence.executionId,
      observedSlot: fence.slot,
    });
  }
  if (!WORKER_RECEIPT_NONCE_PATTERN.test(fence.nonce)) {
    throw new ClaimFenceContractError(
      "CLAIM_FENCE_INVALID",
      "ClaimFenceV1.nonce 必须是可用于本地 worker receipt 的 UUID v4",
      { details: { field: "nonce" } },
    );
  }
  if (Object.hasOwn(options, "claimId") && options.claimId !== fence.claimId) {
    failFenceScope("claimId 兼容参数与 ClaimFenceV1.claimId 不一致", {
      expectedClaimId: fence.claimId,
      observedClaimId: options.claimId,
    });
  }
  return fence;
};

const assertStoredClaimFence = (expectedFence, state) => assertClaimFenceV1({
  expected: expectedFence,
  observed: state?.workerClaimFence,
});

const claimResultIdentity = (state) => {
  const claimFence = normalizeClaimFenceV1(state?.workerClaimFence);
  return Object.freeze({ claimId: claimFence.claimId, claimFence });
};

const verifySupplementaryReferences = async (paths, item) => {
  if (item.operation !== "prompt_redraw") return;
  for (const reference of item.promptRedraw.referenceSnapshots) {
    const resolved = resolveRevisionSourcePath(paths, reference.sourcePath);
    const snapshot = await readValidatedPngInfo(resolved.absolute);
    if (!snapshot || snapshot.sha256 !== reference.sha256 || snapshot.size !== reference.size) {
      throw new Error(`Prompt 重绘补充参考图已变化：${reference.imageId}`);
    }
  }
};

const workerResult = ({ paths, item, state }) => {
  const full = makeImageRevisionWorkerJob({ paths, item, state, resumed: true });
  const referencedImagePaths = full.referenced_image_paths;
  return {
    done: false,
    ...claimResultIdentity(state),
    queueItemKey: item.imageId,
    assetName: item.assetName,
    attempts: state.attempts,
    operation: item.operation,
    imagegenRequest: {
      prompt: item.effectivePrompt,
      referenced_image_paths: referencedImagePaths,
      execScript: makeImagegenExecScript({
        prompt: item.effectivePrompt,
        referencedImagePaths,
      }),
    },
    inputs: {
      sourceImage: full.sourceImage ?? null,
      referencedImagePaths: [...referencedImagePaths],
    },
  };
};

const selectedItem = ({ queue, progress, batchId }) => {
  for (const item of queue.items) {
    if (item.batchId !== batchId) continue;
    if (item.executionSnapshot?.backend === 'api') continue;
    const state = progress.items[item.imageId];
    assertProgressMatchesQueueItem(state, item);
    if (state?.status === "completed" || isActive(state)) continue;
    if (state?.status === "failed" && (state.terminal || state.attempts >= MAX_IMAGE_REVISION_ATTEMPTS)) {
      continue;
    }
    if (item.operation === "prompt_redraw" && item.preparation?.status !== "ready") continue;
    return { item, prior: state?.status === "failed" ? state : null };
  }
  return null;
};

const makeGeneratingState = ({ item, prior, sourceSnapshot, claimFence }) => {
  const now = new Date().toISOString();
  return {
    status: "generating",
    backend: "builtin",
    batchId: item.batchId,
    imageId: item.imageId,
    inputFingerprint: item.inputFingerprint,
    sourceSha256: item.sourceSha256,
    outputPath: item.outputPath,
    attempts: (prior?.attempts ?? 0) + 1,
    error: "",
    claimedAt: now,
    updatedAt: now,
    workerReceiptNonce: claimFence.nonce,
    workerClaimId: claimFence.claimId,
    workerClaimFence: claimFence,
    workerExecutionId: claimFence.executionId,
    workerSlot: claimFence.slot,
    promptEvidenceVersion: IMAGEGEN_PROMPT_EVIDENCE_VERSION,
    completionPhase: "claimed",
    outputBaseline: { exists: false },
    sourceSnapshot,
  };
};

const claimGloballyScheduledImageRevisionWorker = async (options) => {
  const { root, executionId, batchId, slot, concurrency } = options;
  const expectedFence = normalizeRequiredClaimFence(options);
  const paths = getImageRevisionPaths(root);
  return withPoolTransaction({
    paths,
    executionId,
    slot,
    operation: async () => {
      const [queue, progress] = await Promise.all([
        readImageRevisionQueue(paths),
        readImageRevisionProgress(paths),
      ]);
      const lane = await laneRuntime({
        paths,
        queue,
        batchId,
        fallbackConcurrency: concurrency,
      });
      if (expectedFence.lane !== canonicalLane(lane.lane)) {
        failFenceScope("Claim fence lane 与图库批次类型不一致", {
          expectedLane: canonicalLane(lane.lane),
          observedLane: expectedFence.lane,
        });
      }
      const resumed = findSlotClaim(progress, executionId, slot);
      if (resumed) {
        const item = queue.items.find((candidate) => candidate.imageId === resumed.imageId);
        if (!item || item.batchId !== batchId) throw new Error("图库槽位 claim 不属于当前批次");
        assertStoredClaimFence(expectedFence, resumed.state);
        await verifySupplementaryReferences(paths, item);
        return workerResult({ paths: claimPaths(paths, resumed.state.workerReceiptNonce), item, state: resumed.state });
      }
      const activeStates = Object.values(progress.items).filter(isActive);
      const legacyActive = activeStates.some((state) => !cleanText(state.workerExecutionId));
      const observedPipelineLock = await readPipelineLock(paths.pipelineLockPath);
      const transientOwner = observedPipelineLock?.leaseMode === "transient"
        ? await classifyTransientPipelineLockOwner(observedPipelineLock)
        : null;
      const pipelineLock = ["dead", "identity_mismatch"].includes(transientOwner)
        ? null
        : observedPipelineLock;
      const incompatiblePipelineLock = pipelineLock
        && !(pipelineLock.leaseMode === "durable"
          && pipelineLock.kind === "image_generation");
      if (legacyActive || incompatiblePipelineLock) {
        return { done: true, busy: true, compatibilityClaimActive: true };
      }
      const activeCount = activeCountForLane(queue, progress, lane.lane);
      const blocked = slot > lane.configuredConcurrency || activeCount >= lane.configuredConcurrency
        ? { done: true, busy: true }
        : null;
      if (blocked) return blocked;
      const selected = selectedItem({ queue, progress, batchId });
      if (!selected) return { done: true };
      const { item, prior } = selected;
      const source = resolveRevisionSourcePath(paths, item.sourcePath);
      const output = resolveRevisionOutputPath(paths, item.outputPath);
      const sourceSnapshot = await assertRevisionSourceUnchanged(paths, item, source);
      await verifySupplementaryReferences(paths, item);
      await ensureRevisionOutputParent(paths, output);
      await assertRevisionOutputAbsent(paths, output);
      const state = makeGeneratingState({
        item,
        prior,
        sourceSnapshot,
        claimFence: expectedFence,
      });
      progress.items[item.imageId] = state;
      await writeJsonAtomic(paths.progressPath, {
        ...progress,
        updatedAt: new Date().toISOString(),
      });
      return workerResult({ paths: claimPaths(paths, expectedFence.nonce), item, state });
    },
  });
};

const rehydrateExactImageRevisionClaim = async (options) => {
  const { root, executionId, batchId, slot, concurrency } = options;
  const expectedFence = normalizeRequiredClaimFence(options);
  const paths = getImageRevisionPaths(root);
  return withPoolTransaction({
    paths,
    executionId,
    slot,
    operation: async () => {
      const [queue, progress] = await Promise.all([
        readImageRevisionQueue(paths),
        readImageRevisionProgress(paths),
      ]);
      const lane = await laneRuntime({
        paths,
        queue,
        batchId,
        fallbackConcurrency: concurrency,
      });
      if (expectedFence.lane !== canonicalLane(lane.lane)) {
        failFenceScope("Claim fence lane 与图库批次类型不一致", {
          expectedLane: canonicalLane(lane.lane),
          observedLane: expectedFence.lane,
        });
      }
      const active = findSlotClaim(progress, executionId, slot);
      if (active) {
        const item = queue.items.find((candidate) => candidate.imageId === active.imageId);
        if (!item || item.batchId !== batchId) throw new Error("恢复图库槽位 claim 不属于当前批次");
        assertStoredClaimFence(expectedFence, active.state);
        await verifySupplementaryReferences(paths, item);
        return workerResult({
          paths: claimPaths(paths, active.state.workerReceiptNonce),
          item,
          state: active.state,
        });
      }
      const terminal = Object.entries(progress.items).filter(([, state]) => (
        state?.workerClaimFence?.claimId === expectedFence.claimId
      ));
      if (terminal.length > 1) throw new Error("同一图库 claim fence 对应多个本地图片状态");
      if (terminal.length === 1) {
        const [queueItemKey, state] = terminal[0];
        assertStoredClaimFence(expectedFence, state);
        return {
          done: true,
          recoveryState: "terminal",
          queueItemKey,
          claimFence: expectedFence,
        };
      }
      return {
        done: true,
        recoveryState: "absent",
        claimFence: expectedFence,
      };
    },
  });
};

/** Public/legacy start is a permanent fail-closed compatibility entry. */
export const startPooledImageRevisionWorker = async () => globalSchedulerRequired();

export const getPooledImageRevisionWorkerStatus = async ({ root, batchId }) => {
  const paths = getImageRevisionPaths(root);
  const [queue, progress] = await Promise.all([
    readImageRevisionQueue(paths),
    readImageRevisionProgress(paths),
  ]);
  const active = Object.values(progress.items).some(
    (state) => state?.batchId === batchId && isActive(state),
  );
  if (active) return { done: false, active: true };
  return selectedItem({ queue, progress, batchId }) ? { done: false } : { done: true };
};

const {
  recoverPooledImageRevisionClaimInternal,
  completePooledImageRevisionWorkerInternal,
  failPooledImageRevisionWorkerInternal,
} = createPooledImageRevisionSettlement({
  laneRuntime,
  canonicalLane,
  normalizeRequiredClaimFence,
  assertStoredClaimFence,
  claimResultIdentity,
});

export const recoverPooledImageRevisionClaim = async (options) => (
  recoverPooledImageRevisionClaimInternal(options)
);

export const completePooledImageRevisionWorker = async (options) => (
  completePooledImageRevisionWorkerInternal(options)
);

export const failPooledImageRevisionWorker = async (options) => (
  failPooledImageRevisionWorkerInternal(options)
);

/**
 * Issue the frozen production coordinator capability for Gallery ImageGen.
 * A structurally identical object cannot pass the module-private brand check.
 */
export const createPooledImageRevisionCoordinatorCapability = () => {
  const capability = Object.freeze({
    async claimNext(options) {
      requireCoordinatorCapability(this);
      try {
        return await withDerivationClaimAdmission(getImageRevisionPaths(options.root), options.batchId,
          () => claimGloballyScheduledImageRevisionWorker(options));
      } catch (error) {
        if (error?.code === 'DERIVATION_BATCH_STOPPED') return { done: true, stopped: true };
        throw error;
      }
    },
    async rehydrateClaim(options) {
      requireCoordinatorCapability(this);
      return rehydrateExactImageRevisionClaim(options);
    },
    async recover(options) {
      requireCoordinatorCapability(this);
      return recoverPooledImageRevisionClaimInternal(options, {
        recordPoolFeedback: false,
      });
    },
    async settleCompleted(options) {
      requireCoordinatorCapability(this);
      return completePooledImageRevisionWorkerInternal(options, {
        recordPoolFeedback: false,
      });
    },
    async settleFailed(options) {
      requireCoordinatorCapability(this);
      return failPooledImageRevisionWorkerInternal(options, {
        recordPoolFeedback: false,
      });
    },
    async settleIsolated(options) {
      requireCoordinatorCapability(this);
      return failPooledImageRevisionWorkerInternal({
        ...options,
        forceTerminal: true,
      }, {
        recordPoolFeedback: false,
      });
    },
  });
  coordinatorCapabilities.add(capability);
  return capability;
};
