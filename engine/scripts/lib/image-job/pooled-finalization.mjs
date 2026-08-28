import fs from "node:fs/promises";
import path from "node:path";

import {
  assertSafeOutputPath,
  resolveImageOutputPath,
  writeJsonAtomic,
} from "../pipeline_runtime.mjs";
import {
  assertImagegenPromptEvidenceMatchesClaim,
} from "../imagegen-prompt-evidence.mjs";
import { recordImagegenPoolSuccess } from "../imagegen-pool-state.mjs";
import { recordImagegenFinalizationError } from "../imagegen-finalization-diagnostic.mjs";
import { recoverImagegenPersistenceArtifacts } from "../imagegen-persistence-recovery.mjs";
import {
  installStagedImagegenOutput,
} from "../imagegen-output-staging.mjs";
import { writeGenerationGalleryReceipt } from "./gallery-receipt.mjs";
import {
  getImageGenerationReceiptPaths,
  writeImageGenerationWorkerReceipt,
} from "./worker-receipt.mjs";
import {
  assertContextRootUnchanged,
  configuredConcurrencyFor,
  openContext,
} from "./pool-context.mjs";

export const commitPooledGenerationArtifacts = async ({
  root,
  opened,
  item,
  state,
  progress,
  receiptPaths,
  staged,
  evidence,
  recordPoolFeedback = true,
  maybeFault = () => {},
}) => {
  assertImagegenPromptEvidenceMatchesClaim({
    evidence,
    claimType: "generation",
    claimId: item.key,
    nonce: state.workerReceiptNonce,
    outputSha256: staged.snapshot.sha256,
  });
  if (state.completionPhase !== "committing") {
    state.completionPhase = "committing";
    state.updatedAt = new Date().toISOString();
    progress.items[item.key] = state;
    await writeJsonAtomic(opened.progressPath, progress);
  }
  await maybeFault("after_committing_marker", { opened, item, state, staged, evidence });
  await assertContextRootUnchanged(opened);
  const output = resolveImageOutputPath(root, opened.imageOutputRoot, item.outputPath);
  const stored = await installStagedImagegenOutput({
    outputRoot: opened.imageOutputRoot,
    outputPath: output.absolute,
    stagedPath: staged.path,
    expected: staged.snapshot,
    replaceInvalid: true,
  });
  await writeImageGenerationWorkerReceipt(receiptPaths, {
    version: 1,
    kind: "image-generation-worker-receipt",
    nonce: state.workerReceiptNonce,
    key: item.key,
    status: "completed",
    outputPath: item.outputPath,
    usedPrompt: evidence.revisedPrompt,
    error: "",
  });
  const gallery = await writeGenerationGalleryReceipt({
    skillRoot: root,
    item,
    outputSnapshot: stored,
    usedPrompt: evidence.revisedPrompt,
    backend: "builtin",
    generationIdentity: state.workerReceiptNonce,
  });
  progress.items[item.key] = {
    ...state,
    status: "completed",
    error: "",
    updatedAt: new Date().toISOString(),
    completionPhase: "completed",
    file: {
      sha256: stored.sha256,
      size: stored.size,
      width: stored.width,
      height: stored.height,
    },
    galleryReceiptPath: gallery.path,
  };
  await writeJsonAtomic(opened.progressPath, progress);
  if (recordPoolFeedback) {
    await recordImagegenPoolSuccess(opened.poolStatePath, configuredConcurrencyFor(opened.context));
  }
};

export const assertNoPublishedGenerationOutput = async ({ root, opened, item }) => {
  const output = resolveImageOutputPath(root, opened.imageOutputRoot, item.outputPath);
  try {
    await fs.lstat(opened.imageOutputRoot);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  await assertSafeOutputPath(opened.imageOutputRoot, output.absolute);
  try {
    const value = await fs.lstat(output.absolute);
    throw new Error(`被回收的出图 claim 已存在未提交输出（${value.size} bytes），禁止静默丢弃`);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
};

export const recoverCommittingPooledGenerationClaims = async ({
  root,
  cacheDir,
  queue,
  progress,
  activeEntries,
}) => {
  const itemsByKey = new Map(queue.items.map((item) => [item.key, item]));
  let opened = null;
  const ensureOpened = async () => {
    if (opened) return opened;
    opened = await openContext({ root });
    const [openedCacheDir, requestedCacheDir] = await Promise.all([
      fs.realpath(opened.cacheDir),
      fs.realpath(cacheDir),
    ]);
    if (openedCacheDir !== requestedCacheDir) {
      throw new Error("出图回收缓存根与当前项目不一致");
    }
    return opened;
  };
  if (activeEntries.some(([, state]) => state.generatedImagePath || state.completionPhase)) {
    await ensureOpened();
  }
  const outputContext = () => opened ?? { imageOutputRoot: path.join(root, "输出", "资产图") };
  const completed = new Set();
  const retryable = new Set();
  const transient = new Map();
  const blocked = new Map();
  for (const [key, state] of activeEntries) {
    let item = opened?.context.itemByKey.get(key) ?? itemsByKey.get(key);
    if (!item) throw new Error(`出图回收 claim 不属于当前队列：${key}`);
    const receiptPaths = getImageGenerationReceiptPaths(root, cacheDir, {
      nonce: state.workerReceiptNonce,
    });
    const claimRoot = path.dirname(receiptPaths.promptEvidencePath);
    const stagedPath = path.join(claimRoot, "generated-output.png");
    const recordRecoveryError = (error) => recordImagegenFinalizationError({
      claimRoot,
      phase: "server_persistence_recovery",
      error,
      generatedImagePath: state.generatedImagePath ?? "",
      stagedPath,
      evidencePath: receiptPaths.promptEvidencePath,
      committing: state.completionPhase === "committing",
    });
    try {
      await ensureOpened();
      item = opened.context.itemByKey.get(key) ?? item;
      const expectedPrompt = opened.context.finalRequestByKey.get(item.key)?.prompt;
      if (!expectedPrompt) throw new Error(`任务 ${item.key} 缺少定稿 ImageGen 请求`);
      const recovered = await recoverImagegenPersistenceArtifacts({
        cacheRoot: receiptPaths.workerCacheDir,
        claimRoot,
        evidencePath: receiptPaths.promptEvidencePath,
        generatedImagePath: state.generatedImagePath,
        expectedPrompt,
        claimedAt: state.claimedAt ?? state.updatedAt,
        claimType: "generation",
        claimId: item.key,
        nonce: state.workerReceiptNonce,
      });
      await commitPooledGenerationArtifacts({
        root,
        opened,
        item,
        state,
        progress,
        receiptPaths,
        staged: { path: recovered.stagedPath, snapshot: recovered.stagedSnapshot },
        evidence: recovered.evidence,
      });
      completed.add(key);
    } catch (error) {
      if (error?.code === "IMAGEGEN_EVIDENCE_NOT_FLUSHED") {
        await recordRecoveryError(error);
        transient.set(key, error);
        continue;
      }
      const message = String(error?.message ?? error);
      if (/(?:最终输出|claim|证据|nonce|SHA-256|不属于|禁止覆盖|已经变化|另一份)/u.test(message)) {
        await recordRecoveryError(error);
        blocked.set(key, error);
        continue;
      }
      try {
        await assertNoPublishedGenerationOutput({ root, opened: outputContext(), item });
        await recordRecoveryError(error);
        retryable.add(key);
      } catch (conflict) {
        await recordRecoveryError(conflict);
        blocked.set(key, conflict);
      }
    }
  }
  return Object.freeze({ completed, retryable, transient, blocked, opened });
};
