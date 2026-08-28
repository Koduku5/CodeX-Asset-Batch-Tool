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
  createImageGenerationWorkerReceiptNonce,
  getImageGenerationReceiptPaths,
  writeImageGenerationWorkerReceipt,
} from "./worker-receipt.mjs";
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
  imagegenPoolAdmission,
  reconcileImagegenPoolState,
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

const makeWorkerJob = ({ context, item, state }) => {
  const request = context.finalRequestByKey.get(item.key);
  if (!request?.prompt) throw new Error(`任务 ${item.key} 缺少定稿 ImageGen 请求`);
  const referencedImagePaths = context.referencePathsByKey.get(item.key) ?? [];
  return {
    done: false,
    claimId: state.workerReceiptNonce,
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
  expectedClaimId = "",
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
      || (expectedClaimId && state.workerReceiptNonce !== expectedClaimId)
    ) {
      continue;
    }
    if (!allowedKeys.has(key)) {
      throw new Error(`槽位 ${slot} 的已完成 claim 位于当前活动范围外：${key}；禁止普通恢复`);
    }
    matches.push([key, state]);
  }
  if (expectedClaimId && matches.length > 1) {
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

const claimNext = async ({ root, executionId, slot }, reusableContext = null) => {
  const opened = reusableContext ?? await openContext({ root });
  await assertContextRootUnchanged(opened);
  await mkdir(opened.storage.builtinGeneration, { recursive: true });
  const session = await ensureImageGenerationExecutionSession(opened.cacheDir, executionId);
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
        return makeWorkerJob({ context: opened.context, item, state: resumed.state });
      }
      if (progress.paused === true) {
        return { done: true, paused: true, releaseExecution: !hasExecutionClaim({ progress, executionId }) };
      }
      const eligibleProgress = progressWithOnlyProvenCompletedImages(opened.context, progress);
      const poolState = await reconcileImagegenPoolState(
        opened.poolStatePath,
        configuredConcurrencyFor(opened.context),
      );
      const blocked = imagegenPoolAdmission({
        state: poolState,
        slot,
        activeCount: activeBuiltinClaimCount(progress),
      });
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
      const nonce = createImageGenerationWorkerReceiptNonce();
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
        workerClaimId: nonce,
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
  if (claimed.releaseExecution) {
    await completeImageGenerationExecutionSession(opened.cacheDir, session);
  }
  const { releaseExecution: _releaseExecution, ...result } = claimed;
  return result;
};

const persistGeneratedPath = async ({ root, executionId, slot, claimId: expectedClaimId = "", generatedPath }) => {
  const opened = await openContext({ root });
  await assertContextRootUnchanged(opened);
  await ensureImageGenerationExecutionSession(opened.cacheDir, executionId);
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
      if (expectedClaimId && state.workerReceiptNonce !== expectedClaimId) {
        throw new Error("完成回写 claim 已变化，拒绝采用迟到的 ImageGen 结果");
      }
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
  claimId: expectedClaimId = "",
  generatedPath,
  generatedImageRoot,
  sessionRoots,
  maybeFault = () => {},
}) => {
  const journal = await persistGeneratedPath({
    root,
    executionId,
    slot,
    claimId: expectedClaimId,
    generatedPath,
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
        if (!claim || claim.key !== item.key || claim.state.workerReceiptNonce !== state.workerReceiptNonce) {
          throw new Error("完成提交时当前槽位 claim 已变化");
        }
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
    result: { claimId: state.workerReceiptNonce, assetName: item.assetName },
  };
};

const failClaim = async ({
  root,
  executionId,
  slot,
  claimId: expectedClaimId = "",
  errorCode,
}) => {
  const opened = await openContext({ root });
  await assertContextRootUnchanged(opened);
  await ensureImageGenerationExecutionSession(opened.cacheDir, executionId);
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
      if (expectedClaimId && claim.state.workerReceiptNonce !== expectedClaimId) {
        throw new Error("失败提交 claim 已变化，拒绝修改新的出图 claim");
      }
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
      await recordImagegenPoolFailure(
        opened.poolStatePath,
        configuredConcurrencyFor(opened.context),
        errorCode,
      );
      return { claimId: state.workerReceiptNonce, assetName: item.assetName };
    },
  });
  return { context: opened, result };
};

const recoverGenerationClaim = async ({ root, executionId, slot, claimId: expectedClaimId = "" }) => {
  const opened = await openContext({ root });
  await assertContextRootUnchanged(opened);
  await ensureImageGenerationExecutionSession(opened.cacheDir, executionId);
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
      if (claim && expectedClaimId && claim.state.workerReceiptNonce !== expectedClaimId) {
        const prior = findCompletedSlotClaim({
          progress,
          executionId,
          slot,
          allowedKeys: opened.context.activeScopeKeys,
          expectedClaimId,
        });
        if (!prior) throw new Error("回写 claim 已变化，拒绝采用迟到的 ImageGen 结果");
        const item = opened.context.itemByKey.get(prior[0]);
        if (!item) throw new Error("已完成 claim 不属于当前队列");
        assertClaimItemIdentity(item, prior[1], "已完成 claim 的资产输入身份已变化，禁止普通恢复");
        return {
          context: opened,
          recovered: { claimId: expectedClaimId, assetName: item.assetName },
          state: prior[1],
        };
      }
      if (!claim) {
        const prior = findCompletedSlotClaim({
          progress,
          executionId,
          slot,
          allowedKeys: opened.context.activeScopeKeys,
          expectedClaimId,
        });
        if (!prior) throw new Error(`槽位 ${slot} 没有可恢复的出图 claim`);
        const item = opened.context.itemByKey.get(prior[0]);
        if (!item) throw new Error("已完成 claim 不属于当前队列");
        assertClaimItemIdentity(item, prior[1], "已完成 claim 的资产输入身份已变化，禁止普通恢复");
        return {
          context: opened,
          recovered: { claimId: prior[1].workerReceiptNonce, assetName: item.assetName },
          state: prior[1],
        };
      }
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
      });
      return {
        context: opened,
        recovered: { claimId: state.workerReceiptNonce, assetName: item.assetName },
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

/**
 * Claim or resume only the current ordinary-generation worker slot.
 *
 * Production coordinators use this boundary to obtain the exact local claim
 * identity, then enqueue that identity for global capacity before invoking
 * ImageGen. It never settles a prior claim on the caller's behalf.
 */
export const startPooledImageGenerationWorker = async (options) => claimNext(options);

const requireSplitSettlementClaim = (options) => {
  if (!options || typeof options !== "object" || Array.isArray(options)
    || typeof options.claimId !== "string" || !options.claimId
    || options.claimId.trim() !== options.claimId || /[\u0000-\u001f\u007f]/u.test(options.claimId)) {
    throw new TypeError("split pooled-worker settlement requires an exact non-empty claimId");
  }
  return options;
};

const completeOrRecoverPooledImageGenerationWorkerInternal = async (options) => {
  const recovery = await recoverGenerationClaim(options);
  if (recovery.recovered) {
    return {
      context: recovery.context,
      result: { recovered: recovery.recovered },
    };
  }
  await options.maybeFault?.("after_recovery_before_settlement", {
    claimId: options.claimId ?? "",
    executionId: options.executionId,
    slot: options.slot,
    settlement: "complete",
  });
  const completed = await finalize(options);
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

const failOrRecoverPooledImageGenerationWorkerInternal = async (options) => {
  const recovery = await recoverGenerationClaim(options);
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
      });
      return {
        context: completed.context,
        result: { recovered: completed.result },
      };
    } catch (error) {
      if (!deterministicFinalizationFailure(error)) throw error;
    }
  }
  await options.maybeFault?.("after_recovery_before_settlement", {
    claimId: options.claimId ?? "",
    executionId: options.executionId,
    slot: options.slot,
    settlement: "fail",
  });
  const failed = await failClaim(options);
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
  if (options.command === "complete-and-next") {
    const settled = await completeOrRecoverPooledImageGenerationWorkerInternal(options);
    return {
      ...settled.result,
      next: await claimNext(options, settled.context),
    };
  }
  if (options.command === "fail-and-next") {
    const settled = await failOrRecoverPooledImageGenerationWorkerInternal(options);
    return {
      ...settled.result,
      next: await claimNext(options, settled.context),
    };
  }
  throw new TypeError("未知的内置 ImageGen worker 命令");
};
