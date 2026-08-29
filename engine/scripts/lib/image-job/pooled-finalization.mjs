import fs from "node:fs/promises";
import path from "node:path";

import {
  assertSafeOutputPath,
  resolveImageOutputPath,
  writeJsonAtomic,
} from "../pipeline_runtime.mjs";
import { assertImagegenPromptEvidenceMatchesClaim } from "../imagegen-prompt-evidence.mjs";
import { recordImagegenPoolSuccess } from "../imagegen-pool-state.mjs";
import { recordImagegenFinalizationError } from "../imagegen-finalization-diagnostic.mjs";
import { recoverImagegenPersistenceArtifacts } from "../imagegen-persistence-recovery.mjs";
import {
  assertPreparedImagegenOutputMayPublish,
  discardPreparedImagegenOutput,
  installPreparedImagegenOutput,
  installStagedImagegenOutput,
  prepareStagedImagegenOutputInstall,
} from "../imagegen-output-staging.mjs";
import {
  assertPreparedGenerationGalleryReceiptMayPublish,
  discardPreparedGenerationGalleryReceipt,
  prepareGenerationGalleryReceipt,
  writeGenerationGalleryReceipt,
} from "./gallery-receipt.mjs";
import {
  getImageGenerationReceiptPaths,
  writeImageGenerationWorkerReceipt,
} from "./worker-receipt.mjs";
import {
  assertContextRootUnchanged,
  configuredConcurrencyFor,
  openContext,
} from "./pool-context.mjs";
export const preparePooledGenerationArtifacts = async ({
  root,
  opened,
  item,
  state,
  staged,
  evidence,
}) => {
  assertImagegenPromptEvidenceMatchesClaim({
    evidence,
    claimType: "generation",
    claimId: item.key,
    nonce: state.workerReceiptNonce,
    outputSha256: staged.snapshot.sha256,
  });
  await assertContextRootUnchanged(opened);
  const output = resolveImageOutputPath(root, opened.imageOutputRoot, item.outputPath);
  const outputPublication = await prepareStagedImagegenOutputInstall({
    outputRoot: opened.imageOutputRoot,
    outputPath: output.absolute,
    stagedPath: staged.path,
    expected: staged.snapshot,
    publicationId: state.workerReceiptNonce,
  });
  try {
    const galleryPublication = await prepareGenerationGalleryReceipt({
      skillRoot: root,
      item,
      outputSnapshot: outputPublication.snapshot,
      usedPrompt: evidence.revisedPrompt,
      backend: "builtin",
      generationIdentity: state.workerReceiptNonce,
      publicationSourcePath: outputPublication.publicationSourcePath,
      publicationId: state.workerReceiptNonce,
    });
    return Object.freeze({ outputPublication, galleryPublication });
  } catch (error) {
    await discardPreparedImagegenOutput(outputPublication).catch(() => {});
    throw error;
  }
};

export const discardPreparedPooledGenerationArtifacts = async (prepared) => {
  await Promise.all([
    discardPreparedImagegenOutput(prepared?.outputPublication),
    discardPreparedGenerationGalleryReceipt(prepared?.galleryPublication),
  ]);
};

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
  prepared = null,
  projectIntegrityVerified = false,
}) => {
  if (projectIntegrityVerified !== true) {
    const error = new Error("正式 generation publication 未通过 project integrity gate");
    error.code = "PROJECT_INTEGRITY_GATE_REQUIRED";
    error.reasonCode = "PROJECT_INTEGRITY_GATE_REQUIRED";
    throw error;
  }
  assertImagegenPromptEvidenceMatchesClaim({
    evidence,
    claimType: "generation",
    claimId: item.key,
    nonce: state.workerReceiptNonce,
    outputSha256: staged.snapshot.sha256,
  });
  if (prepared !== null) {
    await assertPreparedImagegenOutputMayPublish(prepared.outputPublication);
    await assertPreparedGenerationGalleryReceiptMayPublish({
      skillRoot: root,
      preparedPublication: prepared.galleryPublication,
    });
  }
  if (state.completionPhase !== "committing") {
    state.completionPhase = "committing";
    state.updatedAt = new Date().toISOString();
    progress.items[item.key] = state;
    await writeJsonAtomic(opened.progressPath, progress);
  }
  await maybeFault("after_committing_marker", { opened, item, state, staged, evidence });
  await assertContextRootUnchanged(opened);
  const output = resolveImageOutputPath(root, opened.imageOutputRoot, item.outputPath);
  const stored = prepared === null
    ? await installStagedImagegenOutput({
        outputRoot: opened.imageOutputRoot,
        outputPath: output.absolute,
        stagedPath: staged.path,
        expected: staged.snapshot,
        replaceInvalid: true,
      })
    : await installPreparedImagegenOutput(prepared.outputPublication);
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
    preparedPublication: prepared?.galleryPublication ?? null,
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
  return Object.freeze({
    pngSha256: stored.sha256,
    size: stored.size,
    width: stored.width,
    height: stored.height,
    galleryReceiptPath: gallery.path,
  });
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

const publicationRequiresRecoveryPort = (key) => {
  const error = new Error(
    `出图 claim ${key} 已观察到可恢复图片；必须由共享 RecoveryPort 完成正式落库`,
  );
  error.code = "IMAGEGEN_RECOVERY_PORT_REQUIRED";
  error.reasonCode = "IMAGEGEN_RECOVERY_PORT_REQUIRED";
  error.protectedRecovery = true;
  return error;
};

const stagedOutputPresent = async (stagedPath) => {
  try {
    const value = await fs.lstat(stagedPath);
    return value.isFile();
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
};
const PROTECTED_COMPLETION_PHASES = new Set(["image_recorded", "committing"]);

const generatedOutputPresent = async (state) => (
  typeof state?.generatedImagePath === "string"
  && await stagedOutputPresent(path.resolve(state.generatedImagePath))
);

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
  const outputContext = () => opened ?? { imageOutputRoot: path.join(root, "输出", "资产图") };
  const completed = new Set();
  const retryable = new Set();
  const transient = new Map();
  const blocked = new Map();
  const publicationRequired = new Map();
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
    if (await stagedOutputPresent(stagedPath)) {
      const error = publicationRequiresRecoveryPort(key);
      await recordRecoveryError(error);
      publicationRequired.set(key, error);
      continue;
    }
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
        searchSessionLogs: false,
      });
      const error = publicationRequiresRecoveryPort(key);
      await recordRecoveryError(error);
      publicationRequired.set(key, error);
    } catch (error) {
      if (PROTECTED_COMPLETION_PHASES.has(state.completionPhase)
        || await generatedOutputPresent(state)
        || await stagedOutputPresent(stagedPath)) {
        await recordRecoveryError(error);
        const protectedError = publicationRequiresRecoveryPort(key);
        protectedError.cause = error;
        publicationRequired.set(key, protectedError);
        continue;
      }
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
  return Object.freeze({
    completed,
    retryable,
    transient,
    blocked,
    publicationRequired,
    opened,
  });
};
