import path from "node:path";

import {
  classifyTransientPipelineLockOwner,
  cleanText,
  readValidatedPngInfo,
  readPipelineLock,
  writeJsonAtomic,
} from "../pipeline_runtime.mjs";
import {
  IMAGEGEN_PROMPT_EVIDENCE_VERSION,
  collectImagegenPromptEvidence,
  readImagegenPromptEvidence,
  writeImagegenPromptEvidence,
} from "../imagegen-prompt-evidence.mjs";
import {
  ClaimFenceContractError,
  assertClaimFenceV1,
  normalizeClaimFenceV1,
} from "../imagegen-claim-contract.mjs";
import { makeImagegenExecScript } from "../imagegen-exec-script.mjs";
import {
  recordImagegenPoolFailure,
} from "../imagegen-pool-state.mjs";
import { readImagegenPoolConfig } from "../imagegen-pool-config.mjs";
import { stageImagegenOutput } from "../imagegen-output-staging.mjs";
import { recordImagegenFinalizationError } from "../imagegen-finalization-diagnostic.mjs";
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
import { commitPooledRevisionArtifacts } from "./pooled-finalization.mjs";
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

const findCompletedRevisionClaim = ({ progress, expectedFence }) => {
  const matches = Object.entries(progress.items)
    .filter(([, state]) => (
      state?.status === "completed"
      && state.workerClaimFence?.claimId === expectedFence.claimId
    ));
  for (const [, state] of matches) assertStoredClaimFence(expectedFence, state);
  if (matches.length > 1) {
    throw new Error("图库存在多个相同 ClaimFenceV1 的已完成结果");
  }
  return matches[0] ?? null;
};

/**
 * Recover exactly one caller-authorized gallery claim.
 *
 * The expected fence is normalized before entering the transaction and is
 * compared with the independently persisted fence before any result is
 * adopted. No identity is inferred from the active progress record.
 */
const recoverPooledImageRevisionClaimInternal = async (
  options,
  { recordPoolFeedback = true } = {},
) => {
  const normalized = requireExactSettlementClaim(options);
  const {
    root, executionId, batchId, slot, concurrency, claimFence: expectedFence,
  } = normalized;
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
      const claim = findSlotClaim(progress, executionId, slot);
      if (!claim || claim.state?.workerClaimFence?.claimId !== expectedFence.claimId) {
        const prior = findCompletedRevisionClaim({ progress, expectedFence });
        if (!prior) {
          if (claim) assertStoredClaimFence(expectedFence, claim.state);
          throw new Error(`图库槽位 ${slot} 没有可恢复的精确 claim`);
        }
        const item = queue.items.find((candidate) => candidate.imageId === prior[0]);
        if (!item || item.batchId !== batchId) throw new Error("已完成图库 claim 不属于当前批次");
        const selectedLane = await laneRuntime({
          paths,
          queue,
          batchId: item.batchId,
          fallbackConcurrency: concurrency,
        });
        normalizeRequiredClaimFence(normalized, canonicalLane(selectedLane.lane));
        return {
          recovered: { ...claimResultIdentity(prior[1]), assetName: item.assetName },
          state: { ...prior[1] },
        };
      }

      assertStoredClaimFence(expectedFence, claim.state);
      const item = queue.items.find((candidate) => candidate.imageId === claim.imageId);
      if (!item || item.batchId !== batchId) throw new Error("图库恢复 claim 不属于当前批次");
      const selectedLane = await laneRuntime({
        paths,
        queue,
        batchId: item.batchId,
        fallbackConcurrency: concurrency,
      });
      normalizeRequiredClaimFence(normalized, canonicalLane(selectedLane.lane));
      const artifacts = claimPaths(paths, claim.state.workerReceiptNonce);
      const stagedPath = path.join(artifacts.claimRoot, "generated-output.png");
      const [stagedSnapshot, evidence] = await Promise.all([
        readValidatedPngInfo(stagedPath),
        readImagegenPromptEvidence(artifacts.promptEvidencePath, { allowMissing: true }),
      ]);
      if (!stagedSnapshot || !evidence) {
        return { recovered: null, state: { ...claim.state } };
      }
      await commitPooledRevisionArtifacts({
        paths,
        item,
        state: claim.state,
        progress,
        staged: { path: stagedPath, snapshot: stagedSnapshot },
        evidence,
        configuredConcurrency: selectedLane.configuredConcurrency,
        poolStatePath: selectedLane.poolStatePath,
        poolStateOptions: selectedLane.poolStateOptions,
        recordPoolFeedback,
      });
      progress.items[item.imageId] = {
        ...progress.items[item.imageId],
        workerClaimId: expectedFence.claimId,
        workerClaimFence: expectedFence,
      };
      await writeJsonAtomic(paths.progressPath, {
        ...progress,
        updatedAt: progress.items[item.imageId].updatedAt,
      });
      return {
        recovered: { ...claimResultIdentity(claim.state), assetName: item.assetName },
        state: { ...claim.state },
      };
    },
  });
};

export const recoverPooledImageRevisionClaim = async (options) => (
  recoverPooledImageRevisionClaimInternal(options)
);

const requireExactSettlementClaim = (options) => {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("图库 pooled-worker 结算必须携带完整 ClaimFenceV1");
  }
  return { ...options, claimFence: normalizeRequiredClaimFence(options) };
};

const persistGeneratedPath = async (options) => {
  const { root, executionId, slot, generatedPath } = options;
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
      const claim = findSlotClaim(progress, executionId, slot);
      if (!claim) throw new Error(`图库槽位 ${slot} 没有可完成的 claim`);
      const item = queue.items.find((candidate) => candidate.imageId === claim.imageId);
      if (!item) throw new Error("图库 claim 不属于当前队列");
      const selectedLane = await laneRuntime({
        paths,
        queue,
        batchId: item.batchId,
        fallbackConcurrency: options.concurrency,
      });
      normalizeRequiredClaimFence(options, canonicalLane(selectedLane.lane));
      assertStoredClaimFence(expectedFence, claim.state);
      if (claim.state.generatedImagePath
        && path.resolve(claim.state.generatedImagePath) !== generatedPath) {
        throw new Error("当前图库 claim 已绑定另一份 ImageGen 输出");
      }
      claim.state.generatedImagePath = generatedPath;
      claim.state.completionPhase = "image_recorded";
      claim.state.updatedAt = new Date().toISOString();
      await writeJsonAtomic(paths.progressPath, {
        ...progress,
        updatedAt: claim.state.updatedAt,
      });
      return { paths, item, state: { ...claim.state } };
    },
  });
};

const completePooledImageRevisionWorkerInternal = async (
  options,
  { recordPoolFeedback = true } = {},
) => {
  const {
    root,
    executionId,
    slot,
    concurrency,
    claimFence: expectedFence,
    generatedPath,
    generatedImageRoot,
    sessionRoots,
    maybeFault = () => {},
  } = requireExactSettlementClaim(options);
  const journal = await persistGeneratedPath({
    root,
    executionId,
    slot,
    concurrency,
    claimFence: expectedFence,
    generatedPath,
  });
  const queue = await readImageRevisionQueue(journal.paths);
  const lane = await laneRuntime({
    paths: journal.paths,
    queue,
    batchId: journal.item.batchId,
    fallbackConcurrency: concurrency,
  });
  const claimSpecificPaths = claimPaths(journal.paths, journal.state.workerReceiptNonce);
  let phase = "stage_output";
  try {
    const staged = await stageImagegenOutput({
      cacheRoot: journal.paths.revisionCacheDir,
      claimRoot: claimSpecificPaths.claimRoot,
      generatedPath,
    });
    phase = "collect_prompt_evidence";
    const evidence = await collectImagegenPromptEvidence({
      generatedImagePath: generatedPath,
      claimType: "revision",
      claimId: journal.item.imageId,
      nonce: journal.state.workerReceiptNonce,
      expectedPrompt: journal.item.effectivePrompt,
      generatedImageRoot,
      sessionRoots,
    });
    phase = "write_prompt_evidence";
    await writeImagegenPromptEvidence({
      evidenceRoot: claimSpecificPaths.claimRoot,
      evidencePath: claimSpecificPaths.promptEvidencePath,
      evidence,
    });
    await maybeFault("before_final_commit", { journal, staged, evidence });
    phase = "commit";
    await withPoolTransaction({
      paths: journal.paths,
      executionId,
      slot,
      operation: async () => {
        const progress = await readImageRevisionProgress(journal.paths);
        const current = findSlotClaim(progress, executionId, slot);
        if (!current || current.imageId !== journal.item.imageId) {
          throw new Error("图库完成提交时槽位 claim 已变化");
        }
        assertStoredClaimFence(expectedFence, journal.state);
        assertStoredClaimFence(expectedFence, current.state);
        await commitPooledRevisionArtifacts({
          paths: journal.paths,
          item: journal.item,
          state: current.state,
          progress,
          staged,
          evidence,
          configuredConcurrency: lane.configuredConcurrency,
          poolStatePath: lane.poolStatePath,
          poolStateOptions: lane.poolStateOptions,
          recordPoolFeedback,
        });
        progress.items[journal.item.imageId] = {
          ...progress.items[journal.item.imageId],
          workerClaimId: expectedFence.claimId,
          workerClaimFence: expectedFence,
        };
        await writeJsonAtomic(journal.paths.progressPath, {
          ...progress,
          updatedAt: progress.items[journal.item.imageId].updatedAt,
        });
      },
    });
  } catch (error) {
    await recordImagegenFinalizationError({
      claimRoot: claimSpecificPaths.claimRoot,
      phase,
      error,
      retryCount: Math.max(0, journal.state.attempts - 1),
      generatedImagePath: generatedPath,
      evidencePath: claimSpecificPaths.promptEvidencePath,
      committing: phase === "commit",
    }).catch(() => undefined);
    throw error;
  }
  return { ...claimResultIdentity(journal.state), assetName: journal.item.assetName };
};

export const completePooledImageRevisionWorker = async (options) => (
  completePooledImageRevisionWorkerInternal(options)
);

const failPooledImageRevisionWorkerInternal = async (
  options,
  { recordPoolFeedback = true } = {},
) => {
  const {
    root,
    executionId,
    slot,
    concurrency,
    claimFence: expectedFence,
    errorCode,
  } = requireExactSettlementClaim(options);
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
      const claim = findSlotClaim(progress, executionId, slot);
      if (!claim) throw new Error(`图库槽位 ${slot} 没有可失败的 claim`);
      assertStoredClaimFence(expectedFence, claim.state);
      const item = queue.items.find((candidate) => candidate.imageId === claim.imageId);
      if (!item) throw new Error("图库失败 claim 不属于当前队列");
      const selectedLane = await laneRuntime({
        paths,
        queue,
        batchId: item.batchId,
        fallbackConcurrency: concurrency,
      });
      normalizeRequiredClaimFence(options, canonicalLane(selectedLane.lane));
      const terminal = claim.state.attempts >= MAX_IMAGE_REVISION_ATTEMPTS;
      const now = new Date().toISOString();
      progress.items[item.imageId] = {
        status: "failed",
        backend: "builtin",
        batchId: item.batchId,
        imageId: item.imageId,
        inputFingerprint: item.inputFingerprint,
        sourceSha256: item.sourceSha256,
        outputPath: item.outputPath,
        attempts: claim.state.attempts,
        error: `IMAGEGEN_${cleanText(errorCode)}`,
        updatedAt: now,
        retryable: !terminal,
        terminal,
        finalizationToken: claim.state.workerReceiptNonce,
        workerReceiptNonce: claim.state.workerReceiptNonce,
        workerClaimId: expectedFence.claimId,
        workerClaimFence: expectedFence,
        workerExecutionId: expectedFence.executionId,
        workerSlot: expectedFence.slot,
        promptEvidenceVersion: IMAGEGEN_PROMPT_EVIDENCE_VERSION,
      };
      await writeJsonAtomic(paths.progressPath, { ...progress, updatedAt: now });
      if (recordPoolFeedback) {
        await recordImagegenPoolFailure(
          selectedLane.poolStatePath,
          selectedLane.configuredConcurrency,
          errorCode,
          selectedLane.poolStateOptions,
        );
      }
      return { ...claimResultIdentity(claim.state), assetName: item.assetName };
    },
  });
};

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
      return claimGloballyScheduledImageRevisionWorker(options);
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
  });
  coordinatorCapabilities.add(capability);
  return capability;
};
