import fs from "node:fs/promises";
import { withDerivationClaimAdmission } from './derivation-batch-store.mjs';

import {
  PIPELINE_LOCK_PROTOCOL_VERSION,
  acquirePipelineLock,
  assertSafeOutputPath,
  canonicalSha256,
  cleanText,
  readValidatedPngInfo,
  readPipelineLock,
  releasePipelineLock,
  rotatePipelineLock,
} from "../pipeline_runtime.mjs";
import { MAX_IMAGE_REVISION_ATTEMPTS } from "./constants.mjs";
import {
  assertRevisionOutputAbsent,
  assertRevisionSourceUnchanged,
  ensureRevisionOutputParent,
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
  createWorkerReceiptNonce,
  readImageRevisionWorkerReceipt,
  removeWorkerReceipt,
  WORKER_RECEIPT_NONCE_PATTERN,
} from "./receipt-contracts.mjs";
import {
  resolveRevisionOutputPath,
  revisionOutputRootFor,
  resolveRevisionSourcePath,
  workerReceiptRelativePath,
  promptEvidenceRelativePath,
} from "./paths.mjs";
import {
  IMAGEGEN_PROMPT_EVIDENCE_KIND,
  IMAGEGEN_PROMPT_EVIDENCE_VERSION,
  assertImagegenPromptEvidenceMatchesClaim,
  generatedImagePathFromEvidence,
  readImagegenPromptEvidence,
  removeImagegenPromptEvidence,
} from "../imagegen-prompt-evidence.mjs";
import { recordImageGenerationStarted } from "../image-generation-started.mjs";

const makeLockedError = (lock, message = "项目流水线锁正被占用") => {
  const error = new Error(`${message}：${lock?.kind ?? "unknown"}:${lock?.key ?? "unknown"}`);
  error.code = "PIPELINE_LOCKED";
  error.lock = lock;
  return error;
};

const assertLockMatchesItem = (lock, item) => {
  if (
    lock.protocolVersion !== PIPELINE_LOCK_PROTOCOL_VERSION ||
    lock.leaseMode !== "durable" ||
    !cleanText(lock.token) ||
    lock.kind !== "image_revision" ||
    lock.key !== item.imageId ||
    lock.batchId !== item.batchId ||
    lock.inputFingerprint !== item.inputFingerprint ||
    lock.sourceSha256 !== item.sourceSha256 ||
    lock.outputPath !== item.outputPath ||
    !["claim_pending", "generating"].includes(lock.transition) ||
    !WORKER_RECEIPT_NONCE_PATTERN.test(lock.workerReceiptNonce ?? "")
  ) {
    throw new Error(`图片返修锁与队列项不一致：${item.imageId}`);
  }
};

const classifyOutput = async (paths, output) => {
  await assertSafeOutputPath(revisionOutputRootFor(paths, output), output.absolute);
  let stat;
  try {
    stat = await fs.lstat(output.absolute);
  } catch (error) {
    if (error?.code === "ENOENT") return { kind: "missing" };
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`返修输出不是安全普通文件：${output.relative}`);
  }
  const snapshot = await readValidatedPngInfo(output.absolute);
  return snapshot
    ? { kind: "valid", snapshot }
    : { kind: "invalid" };
};

export const makeImageRevisionWorkerJob = ({
  paths,
  item,
  state,
  resumed = false,
  resumePhase = "generate",
  workerReceiptReady = false,
  workerReceiptStatus = "",
  generatedImagePath = "",
}) => {
  const source = resolveRevisionSourcePath(paths, item.sourcePath);
  const output = resolveRevisionOutputPath(paths, item.outputPath);
  const redrawReferences = item.operation === "prompt_redraw"
    ? item.promptRedraw.referenceSnapshots.map((reference) => (
      resolveRevisionSourcePath(paths, reference.sourcePath).absolute
    ))
    : [source.absolute];
  return {
    batchId: item.batchId,
    imageId: item.imageId,
    assetKey: item.assetKey,
    assetId: item.assetId,
    assetName: item.assetName,
    assetType: item.assetType,
    parentImageId: item.parentImageId,
    ...(item.operation === "prompt_redraw" ? {} : { sourceImage: source.absolute }),
    referenced_image_paths: redrawReferences,
    basePrompt: item.basePrompt,
    revisionInstruction: item.revisionInstruction,
    effectivePrompt: item.effectivePrompt,
    operation: item.operation ?? "image_revision",
    outputPurpose: item.outputPurpose ?? "primary",
    ...(item.presetSnapshot ? { presetSnapshot: item.presetSnapshot } : {}),
    outputPath: output.absolute,
    outputRelativePath: output.relative,
    inputFingerprint: item.inputFingerprint,
    attempts: state.attempts,
    resumed,
    resumePhase,
    workerReceiptReady,
    ...(generatedImagePath ? { generatedImagePath } : {}),
    workerReceipt: {
      version: 1,
      path: paths.workerReceiptPath,
      relativePath: workerReceiptRelativePath(paths),
      nonce: state.workerReceiptNonce,
      ...(workerReceiptStatus ? { status: workerReceiptStatus } : {}),
    },
    ...(state.promptEvidenceVersion === IMAGEGEN_PROMPT_EVIDENCE_VERSION
      ? {
          promptEvidence: {
            version: IMAGEGEN_PROMPT_EVIDENCE_VERSION,
            kind: IMAGEGEN_PROMPT_EVIDENCE_KIND,
            claimType: "revision",
            claimId: item.imageId,
            path: paths.promptEvidencePath,
            relativePath: promptEvidenceRelativePath(paths),
          },
        }
      : {}),
  };
};

const makeGeneratingState = ({ item, previousState, sourceSnapshot, nonce, now }) => ({
  status: "generating",
  backend: "builtin",
  batchId: item.batchId,
  imageId: item.imageId,
  inputFingerprint: item.inputFingerprint,
  sourceSha256: item.sourceSha256,
  outputPath: item.outputPath,
  attempts: (previousState?.attempts ?? 0) + 1,
  error: "",
  claimedAt: now,
  updatedAt: now,
  workerReceiptNonce: nonce,
  promptEvidenceVersion: IMAGEGEN_PROMPT_EVIDENCE_VERSION,
  outputBaseline: { exists: false },
  sourceSnapshot,
});

const prepareClaimFiles = async (paths, item) => {
  const source = resolveRevisionSourcePath(paths, item.sourcePath);
  const output = resolveRevisionOutputPath(paths, item.outputPath);
  const sourceSnapshot = await assertRevisionSourceUnchanged(paths, item, source);
  await ensureRevisionOutputParent(paths, output);
  await assertRevisionOutputAbsent(paths, output);
  await removeWorkerReceipt(paths);
  await removeImagegenPromptEvidence({
    evidenceRoot: paths.revisionCacheDir,
    evidencePath: paths.promptEvidencePath,
  });
  return { source, output, sourceSnapshot };
};

export const claimImageRevisionJob = (input) => withDerivationClaimAdmission(input.paths, input.selected.item.batchId,
  () => claimImageRevisionJobAdmitted(input));

const claimImageRevisionJobAdmitted = async ({
  paths,
  selected,
  maybeFault = () => {},
}) => {
  const { item, prior } = selected;
  if ((prior?.attempts ?? 0) >= MAX_IMAGE_REVISION_ATTEMPTS) {
    throw new Error(`图片返修已达到最大尝试次数：${item.imageId}`);
  }
  const selectionDigest = canonicalSha256({ item, prior });
  const workerReceiptNonce = createWorkerReceiptNonce();
  const lock = await acquirePipelineLock(paths.pipelineLockPath, {
    kind: "image_revision",
    key: item.imageId,
    batchId: item.batchId,
    inputFingerprint: item.inputFingerprint,
    sourceSha256: item.sourceSha256,
    outputPath: item.outputPath,
    workerReceiptNonce,
    transition: "claim_pending",
    leaseMode: "durable",
  });
  let markerCommitted = false;
  let generatingCommitted = false;
  try {
    maybeFault("after_claim_lock");
    const [lockedQueue, progress] = await Promise.all([
      readImageRevisionQueue(paths),
      readImageRevisionProgress(paths),
    ]);
    const lockedItem = lockedQueue.items.find((candidate) => candidate.imageId === item.imageId);
    const lockedPrior = progress.items[item.imageId] ?? null;
    if (!lockedItem || canonicalSha256({ item: lockedItem, prior: lockedPrior }) !== selectionDigest) {
      throw new Error(`返修任务在锁外选择后发生变化：${item.imageId}`);
    }
    const { sourceSnapshot } = await prepareClaimFiles(paths, item);
    const markerAt = new Date().toISOString();
    progress.items[item.imageId] = {
      status: "claim_pending",
      batchId: item.batchId,
      imageId: item.imageId,
      inputFingerprint: item.inputFingerprint,
      sourceSha256: item.sourceSha256,
      outputPath: item.outputPath,
      attempts: prior?.attempts ?? 0,
      claimToken: lock.token,
      previousState: prior,
      updatedAt: markerAt,
    };
    await writeImageRevisionProgress(paths, progress);
    markerCommitted = true;
    maybeFault("after_claim_marker");

    const generating = makeGeneratingState({
      item,
      previousState: prior,
      sourceSnapshot,
      nonce: workerReceiptNonce,
      now: new Date().toISOString(),
    });
    progress.items[item.imageId] = generating;
    await writeImageRevisionProgress(paths, progress);
    await recordImageGenerationStarted({
      cacheDir: paths.cacheDir,
      lane: ["derivation", "derivation_revision"].includes(item.operation)
        ? "gallery-derivation"
        : "gallery-revision",
      backend: "builtin",
    });
    generatingCommitted = true;
    maybeFault("after_generating_commit");
    return makeImageRevisionWorkerJob({ paths, item, state: generating });
  } catch (error) {
    if (generatingCommitted) throw error;
    const cleanupErrors = [];
    if (markerCommitted) {
      try {
        const progress = await readImageRevisionProgress(paths);
        if (prior) progress.items[item.imageId] = prior;
        else delete progress.items[item.imageId];
        await writeImageRevisionProgress(paths, progress);
      } catch (rollbackError) {
        cleanupErrors.push(rollbackError);
      }
    }
    if (!cleanupErrors.length) {
      try {
        await releasePipelineLock(paths.pipelineLockPath, { token: lock.token });
      } catch (releaseError) {
        cleanupErrors.push(releaseError);
      }
    }
    if (cleanupErrors.length) {
      throw new AggregateError([error, ...cleanupErrors], "图片返修 claim 回滚不完整，需恢复");
    }
    throw error;
  }
};

const resumeGenerating = async ({ paths, item, state, lock }) => {
  assertProgressMatchesQueueItem(state, item);
  assertLockMatchesItem(lock, item);
  if (lock.workerReceiptNonce !== state.workerReceiptNonce) {
    throw new Error(`图片返修锁与进度 nonce 不一致：${item.imageId}`);
  }
  await rotatePipelineLock(paths.pipelineLockPath, { token: lock.token }, {
    transition: "generating",
  });
  const source = resolveRevisionSourcePath(paths, item.sourcePath);
  const output = resolveRevisionOutputPath(paths, item.outputPath);
  await assertRevisionSourceUnchanged(paths, item, source);
  await ensureRevisionOutputParent(paths, output);
  const [outputState, receipt, evidence] = await Promise.all([
    classifyOutput(paths, output),
    readImageRevisionWorkerReceipt(paths, { allowMissing: true }),
    state.promptEvidenceVersion === IMAGEGEN_PROMPT_EVIDENCE_VERSION
      ? readImagegenPromptEvidence(paths.promptEvidencePath, { allowMissing: true })
      : null,
  ]);
  if (evidence && outputState.kind === "valid") {
    assertImagegenPromptEvidenceMatchesClaim({
      evidence,
      claimType: "revision",
      claimId: item.imageId,
      nonce: state.workerReceiptNonce,
      outputSha256: outputState.snapshot.sha256,
    });
  }
  let resumePhase = "generate";
  if (receipt) {
    assertWorkerReceiptMatchesClaim({
      receipt,
      item,
      state,
      requestedStatus: receipt.status,
    });
    if (
      (receipt.status === "completed" && outputState.kind !== "valid") ||
      (receipt.status === "failed" && outputState.kind === "valid")
    ) {
      if (receipt.status !== "completed" || !evidence) {
        throw new Error("worker receipt 状态与返修输出文件不一致");
      }
      if (outputState.kind === "invalid") await removeInvalidRevisionOutput(paths, output);
      resumePhase = "restore_output";
    } else {
      resumePhase = receipt.status === "completed"
        && state.promptEvidenceVersion === IMAGEGEN_PROMPT_EVIDENCE_VERSION
        && !evidence
        ? "write_evidence"
        : "finalize";
    }
  } else if (outputState.kind === "valid") {
    resumePhase = state.promptEvidenceVersion === IMAGEGEN_PROMPT_EVIDENCE_VERSION && !evidence
      ? "write_evidence"
      : "write_receipt";
  } else if (outputState.kind === "invalid") {
    await removeInvalidRevisionOutput(paths, output);
    if (evidence) resumePhase = "restore_output";
  } else if (evidence) {
    resumePhase = "restore_output";
  }
  state.resumedAt = new Date().toISOString();
  state.updatedAt = state.resumedAt;
  const progress = await readImageRevisionProgress(paths);
  progress.items[item.imageId] = state;
  await writeImageRevisionProgress(paths, progress);
  return makeImageRevisionWorkerJob({
    paths,
    item,
    state,
    resumed: true,
    resumePhase,
    workerReceiptReady: Boolean(receipt),
    workerReceiptStatus: receipt?.status ?? "",
    generatedImagePath: resumePhase === "restore_output"
      ? generatedImagePathFromEvidence(evidence)
      : "",
  });
};

const resumePendingClaim = async ({ paths, item, state, lock }) => {
  assertLockMatchesItem(lock, item);
  const previousState = state?.previousState ?? null;
  if ((previousState?.attempts ?? 0) >= MAX_IMAGE_REVISION_ATTEMPTS) {
    throw new Error(`图片返修已达到最大尝试次数：${item.imageId}`);
  }
  const { sourceSnapshot } = await prepareClaimFiles(paths, item);
  await rotatePipelineLock(paths.pipelineLockPath, { token: lock.token }, {
    transition: "claim_pending",
  });
  const progress = await readImageRevisionProgress(paths);
  const generating = makeGeneratingState({
    item,
    previousState,
    sourceSnapshot,
    nonce: lock.workerReceiptNonce,
    now: new Date().toISOString(),
  });
  progress.items[item.imageId] = generating;
  await writeImageRevisionProgress(paths, progress);
  return makeImageRevisionWorkerJob({ paths, item, state: generating, resumed: true });
};

export const recoverImageRevisionClaim = async ({ paths, queue, progress, batchId = "" }) => {
  const lock = await readPipelineLock(paths.pipelineLockPath);
  const active = Object.values(progress.items).find((state) =>
    ["claim_pending", "generating"].includes(state.status));
  if (!lock) {
    if (active?.status === "claim_pending") {
      if (active.previousState) progress.items[active.imageId] = active.previousState;
      else delete progress.items[active.imageId];
      await writeImageRevisionProgress(paths, progress);
      return { continue: true, progress, recovered: "abandoned_claim_marker" };
    }
    if (active) throw new Error("返修进度仍在 generating，但项目流水线锁缺失，禁止猜测恢复");
    const staleReceipt = await readImageRevisionWorkerReceipt(paths, { allowMissing: true });
    const staleEvidence = await readImagegenPromptEvidence(paths.promptEvidencePath, {
      allowMissing: true,
    });
    if (staleReceipt || staleEvidence) {
      const staleImageId = staleReceipt?.imageId ?? staleEvidence?.claimId;
      const terminal = progress.items[staleImageId];
      if (
        !terminal ||
        !["completed", "failed"].includes(terminal.status) ||
        (staleReceipt && terminal.workerReceiptNonce !== staleReceipt.nonce) ||
        (staleEvidence && (
          staleEvidence.claimType !== "revision" ||
          staleEvidence.claimId !== staleImageId ||
          terminal.workerReceiptNonce !== staleEvidence.nonce ||
          terminal.promptEvidenceVersion !== IMAGEGEN_PROMPT_EVIDENCE_VERSION
        ))
      ) {
        throw new Error("检测到没有对应终态或 claim 的返修 worker 工件，禁止自动清理");
      }
      await Promise.all([
        staleReceipt ? removeWorkerReceipt(paths) : false,
        staleEvidence ? removeImagegenPromptEvidence({
          evidenceRoot: paths.revisionCacheDir,
          evidencePath: paths.promptEvidencePath,
        }) : false,
      ]);
      return { continue: true, progress, recovered: "removed_terminal_worker_artifacts" };
    }
    return { continue: true, progress };
  }
  if (lock.kind !== "image_revision") throw makeLockedError(lock);
  const item = queue.items.find((candidate) => candidate.imageId === lock.key);
  if (!item) throw new Error(`图片返修锁引用了队列外任务：${lock.key}`);
  if (batchId && item.batchId !== batchId) {
    throw new Error(`活动返修属于其他批次：${item.batchId}`);
  }
  assertLockMatchesItem(lock, item);
  const state = progress.items[item.imageId];
  if (["completed", "failed"].includes(state?.status)) {
    if (state.finalizationToken !== lock.token) {
      throw new Error(`图片返修终态令牌与残留锁不一致：${item.imageId}`);
    }
    await releasePipelineLock(paths.pipelineLockPath, { token: lock.token });
    await removeWorkerReceipt(paths);
    await removeImagegenPromptEvidence({
      evidenceRoot: paths.revisionCacheDir,
      evidencePath: paths.promptEvidencePath,
    });
    return { continue: true, progress, recovered: "released_terminal_lock" };
  }
  if (state?.status === "generating") {
    return { continue: false, job: await resumeGenerating({ paths, item, state, lock }) };
  }
  if (lock.transition === "claim_pending" && (!state || state.status === "claim_pending")) {
    return { continue: false, job: await resumePendingClaim({ paths, item, state, lock }) };
  }
  throw new Error(`无法恢复图片返修锁与进度组合：${item.imageId}`);
};

export const requireResumeForActiveRevision = async (paths, active) => {
  const lock = await readPipelineLock(paths.pipelineLockPath);
  if (lock?.kind === "image_revision" && lock.key === active.item.imageId) {
    const error = new Error(`图片返修任务已领取，请使用 --resume：${active.item.imageId}`);
    error.code = "REVISION_RESUME_REQUIRED";
    error.lock = lock;
    throw error;
  }
  throw makeLockedError(lock, "图片返修进度已有活动任务");
};
