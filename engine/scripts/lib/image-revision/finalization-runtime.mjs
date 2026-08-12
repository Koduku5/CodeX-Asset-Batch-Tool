import {
  cleanText,
  requirePipelineLock,
  releasePipelineLock,
} from "../pipeline_runtime.mjs";
import {
  IMAGE_ID_PATTERN,
  MAX_IMAGE_REVISION_ATTEMPTS,
} from "./constants.mjs";
import {
  assertRevisionSourceUnchanged,
  ensureRevisionOutputParent,
  readRevisionOutputSnapshot,
  removeInvalidRevisionOutput,
} from "./file-contracts.mjs";
import {
  assertProgressMatchesQueueItem,
  readImageRevisionProgress,
  writeImageRevisionProgress,
} from "./progress-contracts.mjs";
import { readImageRevisionQueue } from "./queue-store.mjs";
import {
  assertWorkerReceiptMatchesClaim,
  makeGalleryReceipt,
  readImageRevisionWorkerReceipt,
  removeWorkerReceipt,
  writeGalleryReceiptImmutable,
} from "./receipt-contracts.mjs";
import {
  resolveRevisionOutputPath,
  resolveRevisionSourcePath,
} from "./paths.mjs";
import {
  IMAGEGEN_PROMPT_EVIDENCE_VERSION,
  assertImagegenPromptEvidenceMatchesClaim,
  readImagegenPromptEvidence,
  removeImagegenPromptEvidence,
} from "../imagegen-prompt-evidence.mjs";

const terminalStateMatches = (state, status) =>
  (status === "completed" && state?.status === "completed") ||
  (status === "failed" && state?.status === "failed");

const releaseFinalizationLock = async ({ paths, lock, maybeFault }) => {
  try {
    await releasePipelineLock(paths.pipelineLockPath, { token: lock.token });
  } catch (error) {
    const wrapped = new Error("图片返修终态已保存但流水线锁释放失败；请使用 --resume 恢复", {
      cause: error,
    });
    wrapped.code = "REVISION_FINALIZATION_PENDING";
    throw wrapped;
  }
  maybeFault("after_lock_release");
  await removeWorkerReceipt(paths);
  await removeImagegenPromptEvidence({
    evidenceRoot: paths.revisionCacheDir,
    evidencePath: paths.promptEvidencePath,
  });
};

const makeCompletedState = ({
  item,
  state,
  outputSnapshot,
  gallery,
  now,
  completedAt,
  lock,
}) => ({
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
    sha256: outputSnapshot.sha256,
    size: outputSnapshot.size,
    width: outputSnapshot.width,
    height: outputSnapshot.height,
  },
  galleryReceiptPath: gallery.path,
  finalizationToken: lock.token,
  workerReceiptNonce: state.workerReceiptNonce,
  ...(state.promptEvidenceVersion === IMAGEGEN_PROMPT_EVIDENCE_VERSION
    ? { promptEvidenceVersion: IMAGEGEN_PROMPT_EVIDENCE_VERSION }
    : {}),
});

const makeFailedState = ({ item, state, receipt, now, lock }) => {
  const terminal = state.attempts >= MAX_IMAGE_REVISION_ATTEMPTS;
  return {
    status: "failed",
    backend: "builtin",
    batchId: item.batchId,
    imageId: item.imageId,
    inputFingerprint: item.inputFingerprint,
    sourceSha256: item.sourceSha256,
    outputPath: item.outputPath,
    attempts: state.attempts,
    error: cleanText(receipt.error).slice(0, 2_000),
    updatedAt: now,
    retryable: !terminal,
    terminal,
    finalizationToken: lock.token,
    workerReceiptNonce: state.workerReceiptNonce,
    ...(state.promptEvidenceVersion === IMAGEGEN_PROMPT_EVIDENCE_VERSION
      ? { promptEvidenceVersion: IMAGEGEN_PROMPT_EVIDENCE_VERSION }
      : {}),
  };
};

export const finalizeImageRevisionJob = async ({
  paths,
  imageId,
  status,
  maybeFault = () => {},
}) => {
  if (!IMAGE_ID_PATTERN.test(imageId)) throw new Error(`返修 imageId 无效：${imageId}`);
  if (!["completed", "failed"].includes(status)) throw new Error(`返修终态无效：${status}`);
  const [queue, progress] = await Promise.all([
    readImageRevisionQueue(paths),
    readImageRevisionProgress(paths),
  ]);
  const item = queue.items.find((candidate) => candidate.imageId === imageId);
  if (!item) throw new Error(`返修任务不在当前队列：${imageId}`);
  const state = progress.items[imageId];
  assertProgressMatchesQueueItem(state, item);

  if (terminalStateMatches(state, status)) {
    let lock;
    try {
      lock = await requirePipelineLock(paths.pipelineLockPath, {
        kind: "image_revision",
        key: imageId,
      });
    } catch (error) {
      if (error.message === "当前任务未持有流水线锁") return { ...state, idempotent: true };
      throw error;
    }
    if (state.finalizationToken !== lock.token) {
      throw new Error(`返修终态与残留锁令牌不一致：${imageId}`);
    }
    await releaseFinalizationLock({ paths, lock, maybeFault });
    return { ...state, recovered: true };
  }
  if (!state || state.status !== "generating" || state.backend !== "builtin") {
    throw new Error(`返修任务当前不是内置 generating 状态：${imageId}`);
  }

  const lock = await requirePipelineLock(paths.pipelineLockPath, {
    kind: "image_revision",
    key: item.imageId,
    batchId: item.batchId,
    inputFingerprint: item.inputFingerprint,
    sourceSha256: item.sourceSha256,
    outputPath: item.outputPath,
  });
  const receipt = assertWorkerReceiptMatchesClaim({
    receipt: await readImageRevisionWorkerReceipt(paths),
    item,
    state,
    requestedStatus: status,
  });
  const source = resolveRevisionSourcePath(paths, item.sourcePath);
  const output = resolveRevisionOutputPath(paths, item.outputPath);
  const sourceSnapshot = await assertRevisionSourceUnchanged(paths, item, source);
  await ensureRevisionOutputParent(paths, output);

  const now = new Date().toISOString();
  let nextState;
  if (status === "completed") {
    const outputSnapshot = await readRevisionOutputSnapshot(paths, output);
    const promptEvidence = state.promptEvidenceVersion === IMAGEGEN_PROMPT_EVIDENCE_VERSION
      ? assertImagegenPromptEvidenceMatchesClaim({
          evidence: await readImagegenPromptEvidence(paths.promptEvidencePath),
          claimType: "revision",
          claimId: item.imageId,
          nonce: receipt.nonce,
          outputSha256: outputSnapshot.sha256,
        })
      : null;
    const completedAt = new Date(outputSnapshot.mtimeMs).toISOString();
    const galleryReceipt = makeGalleryReceipt({
      item,
      sourceSnapshot,
      outputSnapshot,
      usedPrompt: promptEvidence?.revisedPrompt ?? receipt.usedPrompt,
      createdAt: completedAt,
    });
    const gallery = await writeGalleryReceiptImmutable(paths, galleryReceipt);
    maybeFault("after_gallery_receipt");
    nextState = makeCompletedState({
      item,
      state,
      outputSnapshot,
      gallery,
      now,
      completedAt,
      lock,
    });
  } else {
    await removeInvalidRevisionOutput(paths, output);
    nextState = makeFailedState({ item, state, receipt, now, lock });
  }

  progress.items[imageId] = nextState;
  await writeImageRevisionProgress(paths, progress);
  maybeFault("after_terminal_progress");
  await releaseFinalizationLock({ paths, lock, maybeFault });
  return nextState;
};
