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
  writeImagegenPromptEvidence,
} from "../imagegen-prompt-evidence.mjs";
import { makeImagegenExecScript } from "../imagegen-exec-script.mjs";
import { stageImagegenOutput } from "../imagegen-output-staging.mjs";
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
      if (progress.paused === true) {
        return { done: true, paused: true, releaseExecution: !hasExecutionClaim({ progress, executionId }) };
      }
      const resumed = findSlotClaim({ progress, executionId, slot });
      if (resumed) {
        const item = opened.context.itemByKey.get(resumed.key);
        if (!item) throw new Error("槽位 claim 不属于当前队列");
        return makeWorkerJob({ context: opened.context, item, state: resumed.state });
      }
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
        progress.items,
        opened.context.activeScopeKeys,
        opened.context.builtinPromptBatch?.confirmedAt ?? null,
      );
      const rotation = sheetRoundRobin({ context: opened.context, progress });
      const selected = await selectNextImageJob({
        queue: opened.context.queue,
        onlyKey: "",
        builtinPromptBatch: opened.context.builtinPromptBatch,
        builtinPromptSpecByKey: opened.context.builtinPromptSpecByKey,
        builtinPromptFingerprintByKey: opened.context.builtinPromptFingerprintByKey,
        progress,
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

const persistGeneratedPath = async ({ root, executionId, slot, generatedPath }) => {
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
      const claim = findSlotClaim({ progress, executionId, slot });
      if (!claim) throw new Error(`槽位 ${slot} 没有可完成的出图 claim`);
      const state = claim.state;
      if (state.generatedImagePath && path.resolve(state.generatedImagePath) !== generatedPath) {
        throw new Error("当前 claim 已绑定另一份 ImageGen 输出，禁止替换");
      }
      state.generatedImagePath = generatedPath;
      state.completionPhase = state.completionPhase === "claimed" ? "image_recorded" : state.completionPhase;
      state.updatedAt = new Date().toISOString();
      await writeJsonAtomic(opened.progressPath, progress);
      const item = opened.context.itemByKey.get(claim.key);
      if (!item) throw new Error("当前 claim 不属于出图队列");
      return { ...opened, key: claim.key, item, state: { ...state } };
    },
  });
};

const finalize = async ({
  root,
  executionId,
  slot,
  generatedPath,
  generatedImageRoot,
  sessionRoots,
  maybeFault = () => {},
}) => {
  const journal = await persistGeneratedPath({ root, executionId, slot, generatedPath });
  const { item, state } = journal;
  const expectedPrompt = journal.context.finalRequestByKey.get(item.key)?.prompt;
  if (!expectedPrompt) throw new Error(`任务 ${item.key} 缺少定稿 ImageGen 请求`);
  await assertContextRootUnchanged(journal);
  const receiptPaths = getImageGenerationReceiptPaths(root, journal.cacheDir, { nonce: state.workerReceiptNonce });
  const staged = await stageImagegenOutput({
    cacheRoot: receiptPaths.workerCacheDir,
    claimRoot: path.dirname(receiptPaths.promptEvidencePath),
    generatedPath,
  });
  const evidence = await collectImagegenPromptEvidence({
    generatedImagePath: generatedPath,
    claimType: "generation",
    claimId: item.key,
    nonce: state.workerReceiptNonce,
    expectedPrompt,
    generatedImageRoot,
    sessionRoots,
  });
  await writeImagegenPromptEvidence({
    evidenceRoot: path.dirname(receiptPaths.promptEvidencePath),
    evidencePath: receiptPaths.promptEvidencePath,
    evidence,
  });
  await assertContextRootUnchanged(journal);
  await maybeFault("before_final_commit", { journal, staged, evidence });
  await withQueueTransaction({
    context: journal,
    storage: journal.storage,
    executionId,
    slot,
    operation: async () => {
      const progress = await readProgress(journal.progressPath, journal.context.queue.routingFingerprint);
      const claim = findSlotClaim({ progress, executionId, slot });
      if (!claim || claim.key !== item.key || claim.state.workerReceiptNonce !== state.workerReceiptNonce) {
        throw new Error("完成提交时当前槽位 claim 已变化");
      }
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
  return {
    context: journal,
    result: { claimId: state.workerReceiptNonce, assetName: item.assetName },
  };
};

const failClaim = async ({ root, executionId, slot, errorCode }) => {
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
      const claim = findSlotClaim({ progress, executionId, slot });
      if (!claim) throw new Error(`槽位 ${slot} 没有可失败的出图 claim`);
      const item = opened.context.itemByKey.get(claim.key);
      if (!item) throw new Error("失败提交 claim 不属于当前队列");
      const state = claim.state;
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

export const runImageGenerationWorkerCommand = async (options) => {
  if (options.command === "status") {
    const opened = await openContext({ root: options.root });
    const progress = await readProgress(opened.progressPath, opened.context.queue.routingFingerprint);
    if (progress.paused === true) return { done: true, paused: true };
    const quota = getBuiltinGenerationQuotaState(
      opened.context.builtinPromptBatch,
      progress.items,
      opened.context.activeScopeKeys,
      opened.context.builtinPromptBatch?.confirmedAt ?? null,
    );
    const pending = [...opened.context.activeScopeKeys].some((key) => {
      const state = progress.items[key];
      if (state?.status === "generating") return true;
      if (state?.status === "failed" && state.terminal !== true) {
        return quota.claimedKeys.has(key) || !quota.limitReached;
      }
      return !state && !quota.limitReached;
    });
    return pending ? { done: false } : { done: true };
  }
  if (options.command === "start") return claimNext(options);
  if (options.command === "complete-and-next") {
    const completed = await finalize(options);
    return {
      completed: completed.result,
      next: await claimNext(options, completed.context),
    };
  }
  if (options.command === "fail-and-next") {
    const failed = await failClaim(options);
    return {
      failed: failed.result,
      next: await claimNext(options, failed.context),
    };
  }
  throw new TypeError("未知的内置 ImageGen worker 命令");
};
