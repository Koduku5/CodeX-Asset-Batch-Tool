/**
 * Deterministic desktop bridge for the built-in ImageGen workers.
 *
 * A worker only claims a finalized v5 request, invokes ImageGen, then submits
 * the returned PNG path. Claiming and finalization use short operation-lock
 * transactions; no lock is retained while ImageGen is running, so slots can
 * generate concurrently without seeing each other's prompts or receipts.
 */
import { mkdir } from "node:fs/promises";
import path from "node:path";

import {
  MAX_IMAGE_ATTEMPTS,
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
  getImageGenerationReceiptPaths,
  WORKER_RECEIPT_NONCE_PATTERN,
  writeImageGenerationWorkerReceipt,
} from "./worker-receipt.mjs";
import {
  ClaimFenceContractError,
  assertClaimFenceV1,
  normalizeClaimFenceV1,
} from "../imagegen-claim-contract.mjs";
import {
  IMAGEGEN_PROMPT_EVIDENCE_VERSION,
  collectImagegenPromptEvidence,
  readImagegenPromptEvidence,
  writeImagegenPromptEvidence,
} from "../imagegen-prompt-evidence.mjs";
import { makeImagegenExecScript } from "../imagegen-exec-script.mjs";
import { stageImagegenOutput } from "../imagegen-output-staging.mjs";
import { recordImagegenFinalizationError } from "../imagegen-finalization-diagnostic.mjs";
import {
  completeImageGenerationExecutionSession,
  ensureImageGenerationExecutionSession,
} from "./execution-session.mjs";
import {
  recordImagegenPoolFailure,
} from "../imagegen-pool-state.mjs";
import { commitPooledGenerationArtifacts } from "./pooled-finalization.mjs";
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

const failFenceScope = (message, details = {}) => {
  throw new ClaimFenceContractError("CLAIM_FENCE_SCOPE_MISMATCH", message, { details });
};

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

const normalizeRequiredClaimFence = (options, expectedLane = "generation") => {
  const fence = normalizeClaimFenceV1(options?.claimFence);
  if (fence.lane !== expectedLane) {
    failFenceScope("Claim fence lane 与 pooled-worker lane 不一致", {
      expectedLane,
      observedLane: fence.lane,
    });
  }
  if (fence.executionId !== options.executionId || fence.slot !== options.slot) {
    failFenceScope("Claim fence 与 pooled-worker execution/slot 不一致", {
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

const assertClaimItemIdentity = (item, state, message) => {
  if (
    state?.assetFingerprint !== item?.assetFingerprint
    || state?.assetInputFingerprint !== item?.assetInputFingerprint
  ) {
    throw new Error(message);
  }
};

const findCompletedSlotClaim = ({
  progress,
  executionId,
  slot,
  allowedKeys,
  expectedFence,
}) => {
  if (!(allowedKeys instanceof Set)) {
    throw new TypeError("已完成 claim 恢复缺少严格的活动范围");
  }
  const matches = [];
  for (const [key, state] of Object.entries(progress.items)) {
    if (
      state?.status !== "completed"
      || state.workerExecutionId !== executionId
      || state.workerSlot !== slot
      || state?.workerClaimFence?.claimId !== expectedFence.claimId
    ) {
      continue;
    }
    if (!allowedKeys.has(key)) {
      throw new Error(`槽位 ${slot} 的已完成 claim 位于当前活动范围外：${key}；禁止普通恢复`);
    }
    assertStoredClaimFence(expectedFence, state);
    matches.push([key, state]);
  }
  if (matches.length > 1) {
    throw new Error(`槽位 ${slot} 存在多个相同回执的已完成 claim`);
  }
  return matches
    .sort((left, right) => String(right[1].updatedAt).localeCompare(String(left[1].updatedAt)))[0]
    ?? null;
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

const persistGeneratedPath = async (options, { manageExecutionSession = true } = {}) => {
  const { root, executionId, slot, generatedPath } = options;
  const expectedFence = normalizeRequiredClaimFence(options);
  const opened = await openContext({ root });
  await assertContextRootUnchanged(opened);
  if (manageExecutionSession) {
    await ensureImageGenerationExecutionSession(opened.cacheDir, executionId);
  }
  return withQueueTransaction({
    context: opened,
    storage: opened.storage,
    executionId,
    slot,
    operation: async () => {
      const progress = await readProgress(opened.progressPath, opened.context.queue.routingFingerprint);
      const claim = findSlotClaim({
        progress,
        executionId,
        slot,
        allowedKeys: opened.context.activeScopeKeys,
      });
      if (!claim) throw new Error(`槽位 ${slot} 没有可完成的出图 claim`);
      const state = claim.state;
      assertStoredClaimFence(expectedFence, state);
      if (state.generatedImagePath && path.resolve(state.generatedImagePath) !== generatedPath) {
        throw new Error("当前 claim 已绑定另一份 ImageGen 输出，禁止替换");
      }
      state.generatedImagePath = generatedPath;
      state.completionPhase = state.completionPhase === "claimed" ? "image_recorded" : state.completionPhase;
      state.updatedAt = new Date().toISOString();
      await writeJsonAtomic(opened.progressPath, progress);
      const item = opened.context.itemByKey.get(claim.key);
      if (!item) throw new Error("当前 claim 不属于出图队列");
      assertClaimItemIdentity(item, state, "当前 claim 的资产输入身份已变化，禁止完成回写");
      return { ...opened, key: claim.key, item, state: { ...state } };
    },
  });
};

const finalize = async ({
  root,
  executionId,
  slot,
  claimFence,
  generatedPath,
  generatedImageRoot,
  sessionRoots,
  maybeFault = () => {},
}, { recordPoolFeedback = true, manageExecutionSession = true } = {}) => {
  const journal = await persistGeneratedPath({
    root,
    executionId,
    slot,
    claimFence,
    generatedPath,
  }, { manageExecutionSession });
  const expectedFence = normalizeRequiredClaimFence({
    root,
    executionId,
    slot,
    claimFence,
  });
  const { item, state } = journal;
  const expectedPrompt = journal.context.finalRequestByKey.get(item.key)?.prompt;
  if (!expectedPrompt) throw new Error(`任务 ${item.key} 缺少定稿 ImageGen 请求`);
  await assertContextRootUnchanged(journal);
  const receiptPaths = getImageGenerationReceiptPaths(root, journal.cacheDir, { nonce: state.workerReceiptNonce });
  const claimRoot = path.dirname(receiptPaths.promptEvidencePath);
  let phase = "stage_output";
  try {
    const staged = await stageImagegenOutput({
      cacheRoot: receiptPaths.workerCacheDir,
      claimRoot,
      generatedPath,
    });
    phase = "collect_prompt_evidence";
    const evidence = await collectImagegenPromptEvidence({
      generatedImagePath: generatedPath,
      claimType: "generation",
      claimId: item.key,
      nonce: state.workerReceiptNonce,
      expectedPrompt,
      generatedImageRoot,
      sessionRoots,
    });
    phase = "write_prompt_evidence";
    await writeImagegenPromptEvidence({
      evidenceRoot: claimRoot,
      evidencePath: receiptPaths.promptEvidencePath,
      evidence,
    });
    await assertContextRootUnchanged(journal);
    await maybeFault("before_final_commit", { journal, staged, evidence });
    phase = "commit";
    await withQueueTransaction({
      context: journal,
      storage: journal.storage,
      executionId,
      slot,
      operation: async () => {
        const progress = await readProgress(journal.progressPath, journal.context.queue.routingFingerprint);
        const claim = findSlotClaim({
          progress,
          executionId,
          slot,
          allowedKeys: journal.context.activeScopeKeys,
        });
        if (!claim || claim.key !== item.key) {
          throw new Error("完成提交时当前槽位 claim 已变化");
        }
        assertStoredClaimFence(expectedFence, state);
        assertStoredClaimFence(expectedFence, claim.state);
        assertClaimItemIdentity(item, claim.state, "完成提交时 claim 的资产输入身份已变化");
        await commitPooledGenerationArtifacts({
          root,
          opened: journal,
          item,
          state: claim.state,
          progress,
          receiptPaths,
          staged,
          evidence,
          recordPoolFeedback,
          maybeFault,
        });
      },
    });
  } catch (error) {
    await recordImagegenFinalizationError({
      claimRoot,
      phase,
      error,
      retryCount: Math.max(0, state.attempts - 1),
      generatedImagePath: generatedPath,
      evidencePath: receiptPaths.promptEvidencePath,
      committing: phase === "commit",
    }).catch(() => undefined);
    throw error;
  }
  return {
    context: journal,
    result: { ...claimResultIdentity(state), assetName: item.assetName },
  };
};

const failClaim = async (
  options,
  { recordPoolFeedback = true, manageExecutionSession = true } = {},
) => {
  const { root, executionId, slot, errorCode } = options;
  const expectedFence = normalizeRequiredClaimFence(options);
  const opened = await openContext({ root });
  await assertContextRootUnchanged(opened);
  if (manageExecutionSession) {
    await ensureImageGenerationExecutionSession(opened.cacheDir, executionId);
  }
  const result = await withQueueTransaction({
    context: opened,
    storage: opened.storage,
    executionId,
    slot,
    operation: async () => {
      const progress = await readProgress(opened.progressPath, opened.context.queue.routingFingerprint);
      const claim = findSlotClaim({
        progress,
        executionId,
        slot,
        allowedKeys: opened.context.activeScopeKeys,
      });
      if (!claim) throw new Error(`槽位 ${slot} 没有可失败的出图 claim`);
      assertStoredClaimFence(expectedFence, claim.state);
      const item = opened.context.itemByKey.get(claim.key);
      if (!item) throw new Error("失败提交 claim 不属于当前队列");
      const state = claim.state;
      assertClaimItemIdentity(item, state, "失败提交 claim 的资产输入身份已变化");
      const receiptPaths = getImageGenerationReceiptPaths(root, opened.cacheDir, { nonce: state.workerReceiptNonce });
      await writeImageGenerationWorkerReceipt(receiptPaths, {
        version: 1,
        kind: "image-generation-worker-receipt",
        nonce: state.workerReceiptNonce,
        key: item.key,
        status: "failed",
        outputPath: item.outputPath,
        usedPrompt: "",
        error: `IMAGEGEN_${errorCode}`,
      });
      const attemptLedger = normalizeAttemptLedger(state);
      const builtinAttempt = attemptEntryFor(attemptLedger, "builtin", state.builtinPromptFingerprint);
      attemptLedger.builtin = {
        ...builtinAttempt,
        attempts: state.attempts,
        lastError: `IMAGEGEN_${errorCode}`,
        updatedAt: new Date().toISOString(),
      };
      progress.items[item.key] = {
        ...state,
        status: "failed",
        error: `IMAGEGEN_${errorCode}`,
        updatedAt: new Date().toISOString(),
        completionPhase: "failed",
        retryable: state.attempts < MAX_IMAGE_ATTEMPTS,
        terminal: state.attempts >= MAX_IMAGE_ATTEMPTS,
        attemptLedger,
      };
      await writeJsonAtomic(opened.progressPath, progress);
      if (recordPoolFeedback) {
        await recordImagegenPoolFailure(
          opened.poolStatePath,
          configuredConcurrencyFor(opened.context),
          errorCode,
        );
      }
      return { ...claimResultIdentity(state), assetName: item.assetName };
    },
  });
  return { context: opened, result };
};

const recoverGenerationClaim = async (
  options,
  { recordPoolFeedback = true, manageExecutionSession = true } = {},
) => {
  const { root, executionId, slot } = options;
  const expectedFence = normalizeRequiredClaimFence(options);
  const opened = await openContext({ root });
  await assertContextRootUnchanged(opened);
  if (manageExecutionSession) {
    await ensureImageGenerationExecutionSession(opened.cacheDir, executionId);
  }
  return withQueueTransaction({
    context: opened,
    storage: opened.storage,
    executionId,
    slot,
    operation: async () => {
      const progress = await readProgress(opened.progressPath, opened.context.queue.routingFingerprint);
      const claim = findSlotClaim({
        progress,
        executionId,
        slot,
        allowedKeys: opened.context.activeScopeKeys,
      });
      if (claim && claim.state?.workerClaimFence?.claimId !== expectedFence.claimId) {
        const prior = findCompletedSlotClaim({
          progress,
          executionId,
          slot,
          allowedKeys: opened.context.activeScopeKeys,
          expectedFence,
        });
        if (!prior) throw new Error("回写 claim 已变化，拒绝采用迟到的 ImageGen 结果");
        const item = opened.context.itemByKey.get(prior[0]);
        if (!item) throw new Error("已完成 claim 不属于当前队列");
        assertClaimItemIdentity(item, prior[1], "已完成 claim 的资产输入身份已变化，禁止普通恢复");
        return {
          context: opened,
          recovered: { ...claimResultIdentity(prior[1]), assetName: item.assetName },
          state: prior[1],
        };
      }
      if (!claim) {
        const prior = findCompletedSlotClaim({
          progress,
          executionId,
          slot,
          allowedKeys: opened.context.activeScopeKeys,
          expectedFence,
        });
        if (!prior) throw new Error(`槽位 ${slot} 没有可恢复的出图 claim`);
        const item = opened.context.itemByKey.get(prior[0]);
        if (!item) throw new Error("已完成 claim 不属于当前队列");
        assertClaimItemIdentity(item, prior[1], "已完成 claim 的资产输入身份已变化，禁止普通恢复");
        return {
          context: opened,
          recovered: { ...claimResultIdentity(prior[1]), assetName: item.assetName },
          state: prior[1],
        };
      }
      assertStoredClaimFence(expectedFence, claim.state);
      const item = opened.context.itemByKey.get(claim.key);
      if (!item) throw new Error("恢复提交 claim 不属于当前队列");
      const state = claim.state;
      assertClaimItemIdentity(item, state, "恢复提交 claim 的资产输入身份已变化");
      const receiptPaths = getImageGenerationReceiptPaths(root, opened.cacheDir, {
        nonce: state.workerReceiptNonce,
      });
      const stagedPath = path.join(path.dirname(receiptPaths.promptEvidencePath), "generated-output.png");
      const [stagedSnapshot, evidence] = await Promise.all([
        readValidatedPngInfo(stagedPath),
        readImagegenPromptEvidence(receiptPaths.promptEvidencePath, { allowMissing: true }),
      ]);
      if (!stagedSnapshot || !evidence) {
        return { context: opened, recovered: null, state: { ...state } };
      }
      await commitPooledGenerationArtifacts({
        root,
        opened,
        item,
        state,
        progress,
        receiptPaths,
        staged: { path: stagedPath, snapshot: stagedSnapshot },
        evidence,
        recordPoolFeedback,
      });
      return {
        context: opened,
        recovered: { ...claimResultIdentity(state), assetName: item.assetName },
        state,
      };
    },
  });
};

const deterministicFinalizationFailure = (error) => (
  /(?:提示词证据|ImageGen 返回图片|输出 PNG|定稿 prompt|claim 已变化|不属于当前)/u.test(
    String(error?.message ?? ""),
  )
);

/** Public/legacy start is a permanent fail-closed compatibility entry. */
export const startPooledImageGenerationWorker = async () => globalSchedulerRequired();

const requireSplitSettlementClaim = (options) => {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("split pooled-worker settlement requires a complete ClaimFenceV1");
  }
  return { ...options, claimFence: normalizeRequiredClaimFence(options) };
};

const completeOrRecoverPooledImageGenerationWorkerInternal = async (
  options,
  { recordPoolFeedback = true, manageExecutionSession = true } = {},
) => {
  const recovery = await recoverGenerationClaim(options, {
    recordPoolFeedback,
    manageExecutionSession,
  });
  if (recovery.recovered) {
    return {
      context: recovery.context,
      result: { recovered: recovery.recovered },
    };
  }
  await options.maybeFault?.("after_recovery_before_settlement", {
    claimId: options.claimFence.claimId,
    executionId: options.executionId,
    slot: options.slot,
    settlement: "complete",
  });
  const completed = await finalize(options, { recordPoolFeedback, manageExecutionSession });
  return {
    context: completed.context,
    result: { completed: completed.result },
  };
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

const failOrRecoverPooledImageGenerationWorkerInternal = async (
  options,
  { recordPoolFeedback = true, manageExecutionSession = true } = {},
) => {
  const recovery = await recoverGenerationClaim(options, {
    recordPoolFeedback,
    manageExecutionSession,
  });
  if (recovery.recovered) {
    return {
      context: recovery.context,
      result: { recovered: recovery.recovered },
    };
  }
  if (recovery.state.generatedImagePath) {
    try {
      const completed = await finalize({
        ...options,
        generatedPath: path.resolve(recovery.state.generatedImagePath),
      }, { recordPoolFeedback, manageExecutionSession });
      return {
        context: completed.context,
        result: { recovered: completed.result },
      };
    } catch (error) {
      if (!deterministicFinalizationFailure(error)) throw error;
    }
  }
  await options.maybeFault?.("after_recovery_before_settlement", {
    claimId: options.claimFence.claimId,
    executionId: options.executionId,
    slot: options.slot,
    settlement: "fail",
  });
  const failed = await failClaim(options, { recordPoolFeedback, manageExecutionSession });
  return {
    context: failed.context,
    result: { failed: failed.result },
  };
};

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
      const state = eligibleProgress.items[key];
      if (state?.status === "generating") return true;
      if (state?.currentImageIdentityUnproven === true) return !quota.limitReached;
      if (state?.status === "failed" && state.terminal !== true) {
        return quota.claimedKeys.has(key) || !quota.limitReached;
      }
      return !state && !quota.limitReached;
    });
    return pending ? { done: false } : { done: true };
  }
  if (options.command === "start") return startPooledImageGenerationWorker(options);
  if (options.command === "complete") {
    return completeOrRecoverPooledImageGenerationWorker(options);
  }
  if (options.command === "fail") return failOrRecoverPooledImageGenerationWorker(options);
  if (options.command === "complete-and-next") return {
    ...await completeOrRecoverPooledImageGenerationWorker(options),
    code: "GLOBAL_SCHEDULER_REQUIRED",
    next: null,
  };
  if (options.command === "fail-and-next") return {
    ...await failOrRecoverPooledImageGenerationWorker(options),
    code: "GLOBAL_SCHEDULER_REQUIRED",
    next: null,
  };
  throw new TypeError("未知的内置 ImageGen worker 命令");
};
