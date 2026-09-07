import { writeJsonAtomic } from "../pipeline_runtime.mjs";
import {
  IMAGEGEN_PROMPT_EVIDENCE_VERSION,
  assertImagegenPromptEvidenceMatchesClaim,
} from "../imagegen-prompt-evidence.mjs";
import { recordImagegenPoolSuccess } from "../imagegen-pool-state.mjs";
import {
  assertPreparedImagegenOutputMayPublish,
  discardPreparedImagegenOutput,
  installPreparedImagegenOutput,
  installStagedImagegenOutput,
  prepareStagedImagegenOutputInstall,
} from "../imagegen-output-staging.mjs";
import {
  assertPreparedRevisionSourceUnchanged,
  assertRevisionSourceUnchanged,
  prepareRevisionSourcePublication,
} from "./file-contracts.mjs";
import {
  resolveRevisionOutputPath,
  revisionOutputRootFor,
  resolveRevisionSourcePath,
} from "./paths.mjs";
import {
  assertPreparedGalleryReceiptMayPublish,
  discardPreparedGalleryReceipt,
  makeGalleryReceipt,
  prepareGalleryReceiptImmutable,
  writeGalleryReceiptImmutable,
} from "./receipt-contracts.mjs";

export const preparePooledRevisionArtifacts = async ({
  paths,
  item,
  state,
  staged,
  evidence,
}) => {
  assertImagegenPromptEvidenceMatchesClaim({
    evidence,
    claimType: "revision",
    claimId: item.imageId,
    nonce: state.workerReceiptNonce,
    outputSha256: staged.snapshot.sha256,
  });
  const source = resolveRevisionSourcePath(paths, item.sourcePath);
  const sourcePublication = await prepareRevisionSourcePublication(paths, item, source);
  const output = resolveRevisionOutputPath(paths, item.outputPath);
  const outputPublication = await prepareStagedImagegenOutputInstall({
    outputRoot: revisionOutputRootFor(paths, output),
    outputPath: output.absolute,
    stagedPath: staged.path,
    expected: staged.snapshot,
    publicationId: state.workerReceiptNonce,
  });
  try {
    const galleryPublication = await prepareGalleryReceiptImmutable(
      paths,
      makeGalleryReceipt({
        item,
        sourceSnapshot: sourcePublication.snapshot,
        outputSnapshot: outputPublication.snapshot,
        usedPrompt: evidence.revisedPrompt,
        createdAt: evidence.eventTimestamp,
      }),
      {
        sourcePath: outputPublication.publicationSourcePath,
        publicationId: state.workerReceiptNonce,
      },
    );
    return Object.freeze({ sourcePublication, outputPublication, galleryPublication });
  } catch (error) {
    await discardPreparedImagegenOutput(outputPublication).catch(() => {});
    throw error;
  }
};

export const discardPreparedPooledRevisionArtifacts = async (prepared) => {
  await Promise.all([
    discardPreparedImagegenOutput(prepared?.outputPublication),
    discardPreparedGalleryReceipt(prepared?.galleryPublication),
  ]);
};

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
  prepared = null,
  projectIntegrityVerified = false,
}) => {
  if (projectIntegrityVerified !== true) {
    const error = new Error("正式 Gallery publication 未通过 project integrity gate");
    error.code = "PROJECT_INTEGRITY_GATE_REQUIRED";
    error.reasonCode = "PROJECT_INTEGRITY_GATE_REQUIRED";
    throw error;
  }
  assertImagegenPromptEvidenceMatchesClaim({
    evidence,
    claimType: "revision",
    claimId: item.imageId,
    nonce: state.workerReceiptNonce,
    outputSha256: staged.snapshot.sha256,
  });
  if (prepared !== null) {
    await assertPreparedImagegenOutputMayPublish(prepared.outputPublication);
    await assertPreparedGalleryReceiptMayPublish(paths, prepared.galleryPublication);
  }
  const source = resolveRevisionSourcePath(paths, item.sourcePath);
  const sourceSnapshot = prepared === null
    ? await assertRevisionSourceUnchanged(paths, item, source)
    : await assertPreparedRevisionSourceUnchanged(paths, item, prepared.sourcePublication);
  const output = resolveRevisionOutputPath(paths, item.outputPath);
  const stored = prepared === null
    ? await installStagedImagegenOutput({
        outputRoot: revisionOutputRootFor(paths, output),
        outputPath: output.absolute,
        stagedPath: staged.path,
        expected: staged.snapshot,
        replaceInvalid: true,
      })
    : await installPreparedImagegenOutput(prepared.outputPublication);
  const completedAt = evidence.eventTimestamp;
  const gallery = await writeGalleryReceiptImmutable(paths, makeGalleryReceipt({
    item,
    sourceSnapshot,
    outputSnapshot: stored,
    usedPrompt: evidence.revisedPrompt,
    createdAt: completedAt,
  }), { preparedPublication: prepared?.galleryPublication ?? null });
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
    workerClaimId: state.workerClaimFence?.claimId,
    workerClaimFence: state.workerClaimFence,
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
  return Object.freeze({
    pngSha256: stored.sha256,
    size: stored.size,
    width: stored.width,
    height: stored.height,
    galleryReceiptPath: gallery.path,
  });
};
