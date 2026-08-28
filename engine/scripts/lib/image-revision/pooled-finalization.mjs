import { writeJsonAtomic } from "../pipeline_runtime.mjs";
import {
  IMAGEGEN_PROMPT_EVIDENCE_VERSION,
  assertImagegenPromptEvidenceMatchesClaim,
} from "../imagegen-prompt-evidence.mjs";
import { recordImagegenPoolSuccess } from "../imagegen-pool-state.mjs";
import { installStagedImagegenOutput } from "../imagegen-output-staging.mjs";
import { assertRevisionSourceUnchanged } from "./file-contracts.mjs";
import {
  resolveRevisionOutputPath,
  resolveRevisionSourcePath,
} from "./paths.mjs";
import {
  makeGalleryReceipt,
  writeGalleryReceiptImmutable,
} from "./receipt-contracts.mjs";

export const commitPooledRevisionArtifacts = async ({
  paths,
  item,
  state,
  progress,
  staged,
  evidence,
  configuredConcurrency,
  poolStatePath = paths.poolStatePath,
  poolStateOptions = undefined,
  recordPoolFeedback = true,
}) => {
  assertImagegenPromptEvidenceMatchesClaim({
    evidence,
    claimType: "revision",
    claimId: item.imageId,
    nonce: state.workerReceiptNonce,
    outputSha256: staged.snapshot.sha256,
  });
  const source = resolveRevisionSourcePath(paths, item.sourcePath);
  const sourceSnapshot = await assertRevisionSourceUnchanged(paths, item, source);
  const output = resolveRevisionOutputPath(paths, item.outputPath);
  const stored = await installStagedImagegenOutput({
    outputRoot: paths.revisionOutputRoot,
    outputPath: output.absolute,
    stagedPath: staged.path,
    expected: staged.snapshot,
    replaceInvalid: true,
  });
  const completedAt = evidence.eventTimestamp;
  const gallery = await writeGalleryReceiptImmutable(paths, makeGalleryReceipt({
    item,
    sourceSnapshot,
    outputSnapshot: stored,
    usedPrompt: evidence.revisedPrompt,
    createdAt: completedAt,
  }));
  const now = new Date().toISOString();
  progress.items[item.imageId] = {
    status: "completed",
    backend: "builtin",
    batchId: item.batchId,
    imageId: item.imageId,
    inputFingerprint: item.inputFingerprint,
    sourceSha256: item.sourceSha256,
    outputPath: item.outputPath,
    attempts: state.attempts,
    error: "",
    updatedAt: now,
    completedAt,
    file: {
      sha256: stored.sha256,
      size: stored.size,
      width: stored.width,
      height: stored.height,
    },
    galleryReceiptPath: gallery.path,
    finalizationToken: state.workerReceiptNonce,
    workerReceiptNonce: state.workerReceiptNonce,
    workerExecutionId: state.workerExecutionId,
    workerSlot: state.workerSlot,
    generatedImagePath: state.generatedImagePath,
    promptEvidenceVersion: IMAGEGEN_PROMPT_EVIDENCE_VERSION,
  };
  await writeJsonAtomic(paths.progressPath, { ...progress, updatedAt: now });
  if (recordPoolFeedback) {
    await recordImagegenPoolSuccess(poolStatePath, configuredConcurrency, poolStateOptions);
  }
};
