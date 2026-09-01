/**
 * Deterministic desktop bridge for the built-in ImageGen workers.
 *
 * A worker only claims a finalized v5 request, invokes ImageGen, then submits
 * the returned PNG path. Claiming and finalization use short operation-lock
 * transactions; no lock is retained while ImageGen is running, so slots can
 * generate concurrently without seeing each other's prompts or receipts.
 */
import { mkdir } from "node:fs/promises";

import {
  assertSafeOutputPath,
  attemptEntryFor,
  getBuiltinGenerationQuotaState,
  normalizeAttemptLedger,
  readStableFileSnapshot,
  readValidatedPngInfo,
  resolveImageOutputPath,
  writeJsonAtomic,
} from "../pipeline_runtime.mjs";
import { selectNextImageJob } from "./job-selection.mjs";
import {
  IMAGEGEN_PROMPT_EVIDENCE_VERSION,
} from "../imagegen-prompt-evidence.mjs";
import { makeImagegenExecScript } from "../imagegen-exec-script.mjs";
import {
  completeImageGenerationExecutionSession,
  ensureImageGenerationExecutionSession,
} from "./execution-session.mjs";
import {
  activeBuiltinClaimCount,
  advanceSheetRoundRobin,
  assertContextRootUnchanged,
  configuredConcurrencyFor,
  findSlotClaim,
  hasExecutionClaim,
  openContext,
  readProgress,
  sheetRoundRobin,
  withQueueTransaction,
} from "./pool-context.mjs";
import {
  assertClaimItemIdentity,
  assertStoredClaimFence,
  claimResultIdentity,
  completeOrRecoverPooledImageGenerationWorkerInternal,
  failOrRecoverPooledImageGenerationWorkerInternal,
  isolatePooledImageGenerationWorkerInternal,
  normalizeRequiredClaimFence,
} from "./pooled-worker-settlement.mjs";

const globalSchedulerRequired = () => {
  const error = new Error("普通 ImageGen claim 必须由账号级全局 scheduler 授权");
  error.code = "GLOBAL_SCHEDULER_REQUIRED";
  error.deterministicPreAdmission = true;
  error.outcomeUnknown = false;
  throw error;
};

// A claim-capable worker boundary is intentionally not representable as an
// option bit.  Only objects issued by the factory below are accepted by these
// closures; a structurally identical plain object cannot acquire claim
// authority.  The capability also fixes account-owned feedback semantics for
// completion and failure instead of trusting caller-controlled options.
const coordinatorCapabilities = new WeakSet();

const requireCoordinatorCapability = (capability) => {
  if (!capability || !coordinatorCapabilities.has(capability)) {
    globalSchedulerRequired();
  }
};

const makeWorkerJob = ({ context, item, state }) => {
  const request = context.finalRequestByKey.get(item.key);
  if (!request?.prompt) throw new Error(`任务 ${item.key} 缺少定稿 ImageGen 请求`);
  const referencedImagePaths = context.referencePathsByKey.get(item.key) ?? [];
  const identity = claimResultIdentity(state);
  return {
    done: false,
    ...identity,
    queueItemKey: item.key,
    assetName: item.assetName,
    attempts: state.attempts,
    imagegenRequest: {
      prompt: request.prompt,
      referenced_image_paths: referencedImagePaths,
      execScript: makeImagegenExecScript({
        prompt: request.prompt,
        referencedImagePaths,
      }),
    },
    inputs: {
      referencedImagePaths: [...referencedImagePaths],
    },
  };
};

const progressWithOnlyProvenCompletedImages = (context, progress) => {
  let nextItems = null;
  for (const key of context.activeScopeKeys) {
    const state = progress.items[key];
    if (state?.status !== "completed") continue;
    const item = context.itemByKey.get(key);
    if (
      item
      && state.assetFingerprint === item.assetFingerprint
      && state.assetInputFingerprint === item.assetInputFingerprint
    ) {
      continue;
    }
    nextItems ??= { ...progress.items };
    nextItems[key] = {
      ...(state?.attemptLedger ? { attemptLedger: state.attemptLedger } : {}),
      currentImageIdentityUnproven: true,
    };
  }
  return nextItems ? { ...progress, items: nextItems } : progress;
};

const claimNext = async (
  options,
  reusableContext = null,
  { manageExecutionSession = true } = {},
) => {
  const { root, executionId, slot } = options;
  const expectedFence = normalizeRequiredClaimFence(options);
  const opened = reusableContext ?? await openContext({ root });
  await assertContextRootUnchanged(opened);
  await mkdir(opened.storage.builtinGeneration, { recursive: true });
  const session = manageExecutionSession
    ? await ensureImageGenerationExecutionSession(opened.cacheDir, executionId)
    : null;
  const claimed = await withQueueTransaction({
    context: opened,
    storage: opened.storage,
    executionId,
    slot,
    operation: async () => {
      const progress = await readProgress(opened.progressPath, opened.context.queue.routingFingerprint);
      const resumed = findSlotClaim({
        progress,
        executionId,
        slot,
        allowedKeys: opened.context.activeScopeKeys,
      });
      if (resumed) {
        const item = opened.context.itemByKey.get(resumed.key);
        if (!item) throw new Error("槽位 claim 不属于当前队列");
        assertClaimItemIdentity(item, resumed.state, "槽位 claim 的资产输入身份已变化，禁止普通恢复");
        assertStoredClaimFence(expectedFence, resumed.state);
        return makeWorkerJob({ context: opened.context, item, state: resumed.state });
      }
      if (progress.paused === true) {
        return { done: true, paused: true, releaseExecution: !hasExecutionClaim({ progress, executionId }) };
      }
      const eligibleProgress = progressWithOnlyProvenCompletedImages(opened.context, progress);
      const configuredConcurrency = configuredConcurrencyFor(opened.context);
      const activeCount = activeBuiltinClaimCount(progress);
      const blocked = slot > configuredConcurrency || activeCount >= configuredConcurrency
        ? { done: true, busy: true }
        : null;
      if (blocked) return { ...blocked, releaseExecution: !hasExecutionClaim({ progress, executionId }) };
      const quota = getBuiltinGenerationQuotaState(
        opened.context.builtinPromptBatch,
        eligibleProgress.items,
        opened.context.batchCandidateKeys,
        opened.context.builtinPromptBatch?.confirmedAt ?? null,
        opened.context.itemByKey,
      );
      const rotation = sheetRoundRobin({ context: opened.context, progress });
      const selected = await selectNextImageJob({
        queue: opened.context.queue,
        onlyKey: "",
        builtinPromptBatch: opened.context.builtinPromptBatch,
        builtinPromptSpecByKey: opened.context.builtinPromptSpecByKey,
        builtinPromptFingerprintByKey: opened.context.builtinPromptFingerprintByKey,
        progress: eligibleProgress,
        generationQuota: quota,
        resolveImageOutput: (relativePath) => resolveImageOutputPath(root, opened.imageOutputRoot, relativePath),
        validPngFile: async (file) => Boolean(await readValidatedPngInfo(file)),
        sheetOrder: rotation.sheets,
        startSheetIndex: rotation.startSheetIndex,
        stopAfterSelection: true,
      });
      if (!selected.selected) {
        return { done: true, releaseExecution: !hasExecutionClaim({ progress, executionId }) };
      }
      const { item, attemptLedger, builtinAttempt } = selected.selected;
      const output = resolveImageOutputPath(root, opened.imageOutputRoot, item.outputPath);
      await assertSafeOutputPath(opened.imageOutputRoot, output.absolute, { targetMayBeMissing: true });
      const baseline = await readStableFileSnapshot(output.absolute);
      if (baseline.exists) throw new Error(`目标位置已有未绑定输出，禁止领取：${output.relative}`);
      const claimedAt = new Date().toISOString();
      const nonce = expectedFence.nonce;
      const nextAttempt = builtinAttempt.attempts + 1;
      attemptLedger.builtin = { ...builtinAttempt, attempts: nextAttempt, updatedAt: claimedAt };
      progress.items[item.key] = {
        status: "generating",
        backend: "builtin",
        attempts: nextAttempt,
        outputPath: output.relative,
        error: "",
        updatedAt: claimedAt,
        inputFingerprint: item.inputFingerprint,
        assetFingerprint: item.assetFingerprint,
        assetInputFingerprint: item.assetInputFingerprint,
        builtinPromptFingerprint: opened.context.builtinPromptFingerprintByKey.get(item.key),
        builtinGenerationSession: quota.generationSession,
        outputBaseline: baseline,
        workerReceiptNonce: nonce,
        workerClaimId: expectedFence.claimId,
        workerClaimFence: expectedFence,
        workerExecutionId: executionId,
        workerSlot: slot,
        promptEvidenceVersion: IMAGEGEN_PROMPT_EVIDENCE_VERSION,
        completionPhase: "claimed",
        attemptLedger,
      };
      advanceSheetRoundRobin({ progress, rotation, item });
      await writeJsonAtomic(opened.progressPath, progress);
      return makeWorkerJob({ context: opened.context, item, state: progress.items[item.key] });
    },
  });
  if (claimed.releaseExecution && manageExecutionSession) {
    await completeImageGenerationExecutionSession(opened.cacheDir, session);
  }
  const { releaseExecution: _releaseExecution, ...result } = claimed;
  return result;
};

const rehydrateExactClaim = async (options) => {
  const { root, executionId, slot } = options;
  const expectedFence = normalizeRequiredClaimFence(options);
  const opened = await openContext({ root });
  await assertContextRootUnchanged(opened);
  return withQueueTransaction({
    context: opened,
    storage: opened.storage,
    executionId,
    slot,
    operation: async () => {
      const progress = await readProgress(opened.progressPath, opened.context.queue.routingFingerprint);
      const active = findSlotClaim({
        progress,
        executionId,
        slot,
        allowedKeys: opened.context.activeScopeKeys,
      });
      if (active) {
        const item = opened.context.itemByKey.get(active.key);
        if (!item) throw new Error("恢复槽位 claim 不属于当前队列");
        assertClaimItemIdentity(item, active.state, "恢复槽位 claim 的资产输入身份已变化");
        assertStoredClaimFence(expectedFence, active.state);
        return makeWorkerJob({ context: opened.context, item, state: active.state });
      }
      const terminal = Object.entries(progress.items).filter(([, state]) => (
        state?.workerClaimFence?.claimId === expectedFence.claimId
      ));
      if (terminal.length > 1) throw new Error("同一 claim fence 对应多个本地资产状态");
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

const activateDirectedRetry = async (options) => {
  const { root, executionId, slot, queueItemKey } = options;
  const replacementFence = normalizeRequiredClaimFence(options);
  const previousFence = normalizeRequiredClaimFence({
    ...options,
    claimFence: options.previousClaimFence,
  });
  if (typeof queueItemKey !== "string" || !queueItemKey.trim()) {
    throw new TypeError("directed retry requires an exact queueItemKey");
  }
  if (replacementFence.fenceEpoch <= previousFence.fenceEpoch
    || replacementFence.claimId === previousFence.claimId
    || replacementFence.nonce === previousFence.nonce) {
    throw new Error("directed retry replacement must advance the complete claim fence");
  }
  const opened = await openContext({ root });
  await assertContextRootUnchanged(opened);
  return withQueueTransaction({
    context: opened,
    storage: opened.storage,
    executionId,
    slot,
    operation: async () => {
      const progress = await readProgress(opened.progressPath, opened.context.queue.routingFingerprint);
      const item = opened.context.itemByKey.get(queueItemKey);
      const prior = progress.items[queueItemKey];
      if (!item || !prior) throw new Error("directed retry target is absent from the current queue");
      if (prior.workerClaimFence?.claimId === replacementFence.claimId) {
        assertStoredClaimFence(replacementFence, prior);
        if (prior.status !== "generating") {
          throw new Error("directed retry replacement fence is no longer active");
        }
        return makeWorkerJob({ context: opened.context, item, state: prior });
      }
      const active = findSlotClaim({
        progress,
        executionId,
        slot,
        allowedKeys: opened.context.activeScopeKeys,
      });
      if (active) throw new Error("directed retry slot is already owned by another active claim");
      assertStoredClaimFence(previousFence, prior);
      if (prior.terminal !== true) {
        throw new Error("directed retry can only replace the exact terminal isolated claim");
      }
      assertClaimItemIdentity(item, prior, "directed retry asset input identity changed");
      const output = resolveImageOutputPath(root, opened.imageOutputRoot, item.outputPath);
      await assertSafeOutputPath(opened.imageOutputRoot, output.absolute, { targetMayBeMissing: true });
      const baseline = await readStableFileSnapshot(output.absolute);
      if (baseline.exists) throw new Error("directed retry refuses to overwrite an existing formal output");
      const claimedAt = new Date().toISOString();
      const promptFingerprint = opened.context.builtinPromptFingerprintByKey.get(item.key);
      const attemptLedger = normalizeAttemptLedger(prior);
      const builtinAttempt = attemptEntryFor(attemptLedger, "builtin", promptFingerprint);
      const nextAttempt = Math.max(prior.attempts ?? 0, builtinAttempt.attempts) + 1;
      attemptLedger.builtin = {
        ...builtinAttempt,
        attempts: nextAttempt,
        lastError: "",
        updatedAt: claimedAt,
      };
      progress.items[item.key] = {
        ...prior,
        status: "generating",
        backend: "builtin",
        attempts: nextAttempt,
        outputPath: output.relative,
        error: "",
        updatedAt: claimedAt,
        outputBaseline: baseline,
        workerReceiptNonce: replacementFence.nonce,
        workerClaimId: replacementFence.claimId,
        workerClaimFence: replacementFence,
        workerExecutionId: executionId,
        workerSlot: slot,
        promptEvidenceVersion: IMAGEGEN_PROMPT_EVIDENCE_VERSION,
        completionPhase: "claimed",
        retryable: false,
        terminal: false,
        attemptLedger,
      };
      await writeJsonAtomic(opened.progressPath, progress);
      return makeWorkerJob({ context: opened.context, item, state: progress.items[item.key] });
    },
  });
};

/** Public/legacy start is a permanent fail-closed compatibility entry. */
export const startPooledImageGenerationWorker = async () => globalSchedulerRequired();

const requireSplitSettlementClaim = (options) => {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("split pooled-worker settlement requires a complete ClaimFenceV1");
  }
  return { ...options, claimFence: normalizeRequiredClaimFence(options) };
};

/**
 * Complete or durably recover exactly the slot's existing claim.
 *
 * The returned object contains `completed` or `recovered` only. In particular,
 * this API never claims the next queue item and never returns a `next` field.
 */
export const completeOrRecoverPooledImageGenerationWorker = async (options) => (
  (await completeOrRecoverPooledImageGenerationWorkerInternal(
    requireSplitSettlementClaim(options),
  )).result
);

/**
 * Fail or durably recover exactly the slot's existing claim.
 *
 * A staged valid image is recovered before failure is recorded. The returned
 * object contains `recovered` or `failed` only and never claims another item.
 */
export const failOrRecoverPooledImageGenerationWorker = async (options) => (
  (await failOrRecoverPooledImageGenerationWorkerInternal(
    requireSplitSettlementClaim(options),
  )).result
);

/**
 * Issue the frozen production coordinator capability for ordinary generation.
 *
 * Per-call flags cannot enable this path: claim authority is tied to the
 * module-private WeakSet brand.  Account-scheduled settlement never mutates
 * the historical project-local AIMD state.
 */
export const createPooledImageGenerationCoordinatorCapability = () => {
  const capability = Object.freeze({
    async claimNext(options) {
      requireCoordinatorCapability(this);
      return claimNext(options, null, { manageExecutionSession: false });
    },
    async rehydrateClaim(options) {
      requireCoordinatorCapability(this);
      return rehydrateExactClaim(options);
    },
    async activateDirectedRetry(options) {
      requireCoordinatorCapability(this);
      return activateDirectedRetry(options);
    },
    async settleCompleted(options) {
      requireCoordinatorCapability(this);
      return (
        await completeOrRecoverPooledImageGenerationWorkerInternal(
          requireSplitSettlementClaim(options),
          { recordPoolFeedback: false, manageExecutionSession: false },
        )
      ).result;
    },
    async settleFailed(options) {
      requireCoordinatorCapability(this);
      return (
        await failOrRecoverPooledImageGenerationWorkerInternal(
          requireSplitSettlementClaim(options),
          { recordPoolFeedback: false, manageExecutionSession: false },
        )
      ).result;
    },
    async settleIsolated(options) {
      requireCoordinatorCapability(this);
      const isolated = await isolatePooledImageGenerationWorkerInternal(
        requireSplitSettlementClaim(options),
        { recordPoolFeedback: false, manageExecutionSession: false },
      );
      return { failed: isolated.result };
    },
  });
  coordinatorCapabilities.add(capability);
  return capability;
};

export const runImageGenerationWorkerCommand = async (options) => {
  if (options.command === "status") {
    const opened = await openContext({ root: options.root });
    const progress = await readProgress(opened.progressPath, opened.context.queue.routingFingerprint);
    if (activeBuiltinClaimCount(progress) > 0) return { done: false };
    if (progress.paused === true) return { done: true, paused: true };
    const eligibleProgress = progressWithOnlyProvenCompletedImages(opened.context, progress);
    const quota = getBuiltinGenerationQuotaState(
      opened.context.builtinPromptBatch,
      eligibleProgress.items,
      opened.context.batchCandidateKeys,
      opened.context.builtinPromptBatch?.confirmedAt ?? null,
      opened.context.itemByKey,
    );
    const pending = [...opened.context.activeScopeKeys].some((key) => {
      const item = opened.context.itemByKey.get(key);
      const sheetLimitReached = quota.limitReachedBySheet
        ? quota.limitReachedBySheet[item?.sheetName] === true
        : quota.limitReached;
      const state = eligibleProgress.items[key];
      if (state?.status === "generating") return true;
      if (state?.currentImageIdentityUnproven === true) return !sheetLimitReached;
      if (state?.status === "failed" && state.terminal !== true) {
        return quota.claimedKeys.has(key) || !sheetLimitReached;
      }
      return !state && !sheetLimitReached;
    });
    return pending ? { done: false } : { done: true };
  }
  if (["start", "complete", "fail", "complete-and-next", "fail-and-next"]
    .includes(options.command)) return globalSchedulerRequired();
  throw new TypeError("未知的内置 ImageGen worker 命令");
};
