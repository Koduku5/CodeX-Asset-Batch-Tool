import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { hasExactKeys, parseJsonText, writeJsonAtomic } from '../pipeline_runtime.mjs';
import { IMAGE_ID_PATTERN, IMAGE_REVISION_WORKER_RECEIPT_VERSION, MAX_REVISION_PROMPT_CHARS, MAX_WORKER_RECEIPT_BYTES } from './constants.mjs';
import { ensureImageRevisionCache, toPosixRelativePath, workerReceiptRelativePath } from './paths.mjs';
export const IMAGE_REVISION_WORKER_RECEIPT_KIND = 'image-revision-worker-receipt';
export const WORKER_RECEIPT_NONCE_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;

const WORKER_RECEIPT_KEYS = Object.freeze([
  "version",
  "kind",
  "nonce",
  "imageId",
  "status",
  "outputPath",
  "usedPrompt",
  "error",
]);

export const boundedExactString = (value, label, maxLength, { allowEmpty = false } = {}) => {
  if (typeof value !== "string" || value.length > maxLength) {
    throw new Error(`${label}不是受支持的字符串`);
  }
  if (!allowEmpty && !value.trim()) throw new Error(`${label}不能为空`);
  return value;
};

export const createWorkerReceiptNonce = () => crypto.randomUUID();

export const validateImageRevisionWorkerReceipt = (value) => {
  if (
    !hasExactKeys(value, WORKER_RECEIPT_KEYS) ||
    value.version !== IMAGE_REVISION_WORKER_RECEIPT_VERSION ||
    value.kind !== IMAGE_REVISION_WORKER_RECEIPT_KIND ||
    !WORKER_RECEIPT_NONCE_PATTERN.test(value.nonce) ||
    !IMAGE_ID_PATTERN.test(value.imageId) ||
    !["completed", "failed"].includes(value.status)
  ) {
    throw new Error("图片返修 worker receipt 结构无效");
  }
  const receipt = {
    ...value,
    outputPath: toPosixRelativePath(value.outputPath, "worker receipt 输出路径"),
    usedPrompt: boundedExactString(
      value.usedPrompt,
      "worker receipt usedPrompt",
      MAX_REVISION_PROMPT_CHARS,
      { allowEmpty: value.status === "failed" },
    ),
    error: boundedExactString(value.error, "worker receipt error", 2_000, {
      allowEmpty: value.status === "completed",
    }),
  };
  if (
    (receipt.status === "completed" && receipt.error !== "") ||
    (receipt.status === "failed" && receipt.usedPrompt !== "")
  ) {
    throw new Error("worker receipt 的 completed/failed 字段组合无效");
  }
  return Object.freeze(receipt);
};

export const makeImageRevisionWorkerReceipt = ({
  nonce,
  imageId,
  status,
  outputPath,
  usedPrompt = "",
  error = "",
}) => validateImageRevisionWorkerReceipt({
  version: IMAGE_REVISION_WORKER_RECEIPT_VERSION,
  kind: IMAGE_REVISION_WORKER_RECEIPT_KIND,
  nonce,
  imageId,
  status,
  outputPath,
  usedPrompt,
  error,
});

export const writeImageRevisionWorkerReceipt = async (paths, receipt) => {
  const normalized = validateImageRevisionWorkerReceipt(receipt);
  await ensureImageRevisionCache(paths);
  await writeJsonAtomic(paths.workerReceiptPath, normalized);
  return { ...normalized, path: workerReceiptRelativePath(paths) };
};

export const readImageRevisionWorkerReceipt = async (paths, { allowMissing = false } = {}) => {
  await ensureImageRevisionCache(paths);
  let stat;
  try {
    stat = await fs.lstat(paths.workerReceiptPath);
  } catch (error) {
    if (error?.code === "ENOENT" && allowMissing) return null;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > MAX_WORKER_RECEIPT_BYTES) {
    throw new Error("图片返修 worker receipt 不是安全的普通 JSON 文件");
  }
  const raw = await fs.readFile(paths.workerReceiptPath, "utf8");
  return validateImageRevisionWorkerReceipt(parseJsonText(raw, "图片返修 worker receipt"));
};

export const assertWorkerReceiptMatchesClaim = ({ receipt, item, state, requestedStatus }) => {
  if (
    receipt.nonce !== state.workerReceiptNonce ||
    receipt.imageId !== item.imageId ||
    receipt.status !== requestedStatus ||
    receipt.outputPath !== item.outputPath
  ) {
    throw new Error("worker receipt 不属于当前图片返修 claim");
  }
  if (requestedStatus === "completed" && receipt.usedPrompt !== item.effectivePrompt) {
    throw new Error("worker receipt 的 usedPrompt 与实际获准发送的 effectivePrompt 不一致");
  }
  return receipt;
};

