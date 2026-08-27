import fs from "node:fs/promises";

import {
  PIPELINE_LOCK_PROTOCOL_VERSION,
  assertSafeOutputPath,
  cleanText,
  readStableFileSnapshot,
  readValidatedPngInfo,
} from "../pipeline_runtime.mjs";
import { removeFailedGenerationOutput } from "./gallery-receipt.mjs";
import {
  WORKER_RECEIPT_NONCE_PATTERN,
  assertImageGenerationWorkerReceiptMatchesClaim,
  readImageGenerationWorkerReceipt,
} from "./worker-receipt.mjs";
import {
  IMAGEGEN_PROMPT_EVIDENCE_VERSION,
  assertImagegenPromptEvidenceMatchesClaim,
  generatedImagePathFromEvidence,
  readImagegenPromptEvidence,
} from "../imagegen-prompt-evidence.mjs";

const classifyResumeOutput = async ({ imageOutputRoot, output }) => {
  await assertSafeOutputPath(imageOutputRoot, output.absolute);
  let before;
  try {
    before = await fs.lstat(output.absolute);
  } catch (error) {
    if (error?.code === "ENOENT") return { kind: "missing" };
    throw error;
  }
  if (!before.isFile() || before.isSymbolicLink()) {
    throw new Error(`恢复内置出图时输出不是安全普通文件：${output.relative}`);
  }
  const [snapshot, png] = await Promise.all([
    readStableFileSnapshot(output.absolute),
    readValidatedPngInfo(output.absolute),
  ]);
  if (!snapshot.exists) {
    throw new Error(`恢复内置出图时输出在校验期间消失：${output.relative}`);
  }
  const current = await fs.lstat(output.absolute);
  if (
    !current.isFile() ||
    current.isSymbolicLink() ||
    current.dev !== before.dev ||
    current.ino !== before.ino ||
    current.size !== before.size ||
    current.mtimeMs !== before.mtimeMs
  ) {
    throw new Error(`恢复内置出图时输出在校验期间发生变化：${output.relative}`);
  }
  return png
    ? { kind: "valid", snapshot, png }
    : { kind: "invalid", snapshot };
};

export const inspectImageGenerationResume = async ({
  item,
  state,
  lock,
  imageOutputRoot,
  receiptPaths,
  resolveImageOutput,
}) => {
  if (
    lock?.protocolVersion !== PIPELINE_LOCK_PROTOCOL_VERSION ||
    lock?.leaseMode !== "durable" ||
    lock?.kind !== "image_generation" ||
    lock?.key !== item.key ||
    !cleanText(lock?.token) ||
    lock.assetInputFingerprint !== item.assetInputFingerprint ||
    lock.outputPath !== item.outputPath ||
    state?.backend !== "builtin" ||
    state.assetInputFingerprint !== item.assetInputFingerprint ||
    state?.outputPath !== item.outputPath ||
    !WORKER_RECEIPT_NONCE_PATTERN.test(state?.workerReceiptNonce ?? "") ||
    lock.workerReceiptNonce !== state.workerReceiptNonce
  ) {
    throw new Error("当前内置出图 durable claim 的 nonce 或输出路径绑定无效，禁止恢复");
  }
  const output = resolveImageOutput(item.outputPath);
  const [outputState, receipt, evidence] = await Promise.all([
    classifyResumeOutput({ imageOutputRoot, output }),
    readImageGenerationWorkerReceipt(receiptPaths, { allowMissing: true }),
    state.promptEvidenceVersion === IMAGEGEN_PROMPT_EVIDENCE_VERSION
      ? readImagegenPromptEvidence(receiptPaths.promptEvidencePath, { allowMissing: true })
      : null,
  ]);
  if (evidence && outputState.kind === "valid") {
    assertImagegenPromptEvidenceMatchesClaim({
      evidence,
      claimType: "generation",
      claimId: item.key,
      nonce: state.workerReceiptNonce,
      outputSha256: outputState.snapshot.sha256,
    });
  }
  if (receipt) {
    assertImageGenerationWorkerReceiptMatchesClaim({
      receipt,
      item,
      state,
      requestedStatus: receipt.status,
    });
    if (receipt.status === "completed" && outputState.kind !== "valid") {
      if (!evidence) {
        throw new Error("completed worker receipt 缺少对应的有效 PNG 输出");
      }
      if (outputState.kind === "invalid") {
        await removeFailedGenerationOutput({
          imageOutputRoot,
          outputPath: output.absolute,
          outputBaseline: state.outputBaseline,
        });
      }
      return {
        resumePhase: "restore_output",
        workerReceiptReady: true,
        workerReceiptStatus: receipt.status,
        generatedImagePath: generatedImagePathFromEvidence(evidence),
      };
    }
    if (receipt.status === "failed" && outputState.kind === "valid") {
      throw new Error("failed worker receipt 与有效 PNG 输出状态冲突");
    }
    if (
      receipt.status === "completed" &&
      state.promptEvidenceVersion === IMAGEGEN_PROMPT_EVIDENCE_VERSION &&
      !evidence
    ) {
      return {
        resumePhase: "write_evidence",
        workerReceiptReady: true,
        workerReceiptStatus: receipt.status,
      };
    }
    return {
      resumePhase: "finalize",
      workerReceiptReady: true,
      workerReceiptStatus: receipt.status,
    };
  }
  if (outputState.kind === "invalid") {
    await removeFailedGenerationOutput({
      imageOutputRoot,
      outputPath: output.absolute,
      outputBaseline: state.outputBaseline,
    });
    return evidence
      ? {
          resumePhase: "restore_output",
          workerReceiptReady: false,
          generatedImagePath: generatedImagePathFromEvidence(evidence),
        }
      : { resumePhase: "generate", workerReceiptReady: false };
  }
  if (outputState.kind === "valid") {
    if (state.promptEvidenceVersion === IMAGEGEN_PROMPT_EVIDENCE_VERSION && !evidence) {
      return { resumePhase: "write_evidence", workerReceiptReady: false };
    }
    return { resumePhase: "write_receipt", workerReceiptReady: false };
  }
  return evidence
    ? {
        resumePhase: "restore_output",
        workerReceiptReady: false,
        generatedImagePath: generatedImagePathFromEvidence(evidence),
      }
    : { resumePhase: "generate", workerReceiptReady: false };
};
