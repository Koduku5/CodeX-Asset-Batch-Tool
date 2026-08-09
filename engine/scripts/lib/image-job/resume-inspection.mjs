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
    lock.outputPath !== item.outputPath ||
    state?.backend !== "builtin" ||
    state?.outputPath !== item.outputPath ||
    !WORKER_RECEIPT_NONCE_PATTERN.test(state?.workerReceiptNonce ?? "") ||
    lock.workerReceiptNonce !== state.workerReceiptNonce
  ) {
    throw new Error("当前内置出图 durable claim 的 nonce 或输出路径绑定无效，禁止恢复");
  }
  const output = resolveImageOutput(item.outputPath);
  const [outputState, receipt] = await Promise.all([
    classifyResumeOutput({ imageOutputRoot, output }),
    readImageGenerationWorkerReceipt(receiptPaths, { allowMissing: true }),
  ]);
  if (receipt) {
    assertImageGenerationWorkerReceiptMatchesClaim({
      receipt,
      item,
      state,
      requestedStatus: receipt.status,
    });
    if (receipt.status === "completed" && outputState.kind !== "valid") {
      throw new Error("completed worker receipt 缺少对应的有效 PNG 输出");
    }
    if (receipt.status === "failed" && outputState.kind === "valid") {
      throw new Error("failed worker receipt 与有效 PNG 输出状态冲突");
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
    return { resumePhase: "generate", workerReceiptReady: false };
  }
  if (outputState.kind === "valid") {
    return { resumePhase: "write_receipt", workerReceiptReady: false };
  }
  return { resumePhase: "generate", workerReceiptReady: false };
};
