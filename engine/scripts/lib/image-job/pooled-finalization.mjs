import fs from "node:fs/promises";
import path from "node:path";

import {
  assertSafeOutputPath,
  readValidatedPngInfo,
  resolveImageOutputPath,
  writeJsonAtomic,
} from "../pipeline_runtime.mjs";
import {
  assertImagegenPromptEvidenceMatchesClaim,
  readImagegenPromptEvidence,
} from "../imagegen-prompt-evidence.mjs";
import { recordImagegenPoolSuccess } from "../imagegen-pool-state.mjs";
import { installStagedImagegenOutput } from "../imagegen-output-staging.mjs";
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
  await recordImagegenPoolSuccess(opened.poolStatePath, configuredConcurrencyFor(opened.context));
};

const assertNoPublishedOutput = async ({ root, opened, item }) => {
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
  const needsCommitRecovery = activeEntries.some(([, state]) => (
    state.completionPhase === "committing"
  ));
  const opened = needsCommitRecovery ? await openContext({ root }) : null;
  if (opened) {
    const [openedCacheDir, requestedCacheDir] = await Promise.all([
      fs.realpath(opened.cacheDir),
      fs.realpath(cacheDir),
    ]);
    if (openedCacheDir !== requestedCacheDir) {
      throw new Error("出图回收缓存根与当前项目不一致");
    }
  }
  const outputContext = opened ?? { imageOutputRoot: path.join(root, "输出", "资产图") };
  const completed = new Set();
  for (const [key, state] of activeEntries) {
    const item = opened?.context.itemByKey.get(key) ?? itemsByKey.get(key);
    if (!item) throw new Error(`出图回收 claim 不属于当前队列：${key}`);
    if (state.completionPhase !== "committing") {
      await assertNoPublishedOutput({ root, opened: outputContext, item });
      continue;
    }
    const receiptPaths = getImageGenerationReceiptPaths(root, cacheDir, {
      nonce: state.workerReceiptNonce,
    });
    const stagedPath = path.join(path.dirname(receiptPaths.promptEvidencePath), "generated-output.png");
    const [stagedSnapshot, evidence] = await Promise.all([
      readValidatedPngInfo(stagedPath),
      readImagegenPromptEvidence(receiptPaths.promptEvidencePath, { allowMissing: true }),
    ]);
    if (!stagedSnapshot || !evidence) {
      throw new Error(`正在提交的出图 claim 缺少完整暂存工件：${key}`);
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
    completed.add(key);
  }
  return Object.freeze({ completed, opened });
};
