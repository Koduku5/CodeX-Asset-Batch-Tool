import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  PROJECT_STORAGE_LAYOUT_VERSION,
  projectOwnerPath,
  projectStorageLayoutVersionForScreenplayRoot,
  screenplayStoragePaths,
} from "../project-storage-layout.mjs";

import {
  assertSafeOutputPath,
  cleanText,
  hasExactKeys,
  parseJsonText,
  writeJsonAtomic,
} from "../pipeline_runtime.mjs";
import { IMAGE_ID_PATTERN, MAX_REVISION_PROMPT_CHARS } from "../image-revision/constants.mjs";
import { toPosixRelativePath } from "../image-revision/paths.mjs";

export const IMAGE_GENERATION_WORKER_RECEIPT_VERSION = 1;
export const IMAGE_GENERATION_WORKER_RECEIPT_KIND = "image-generation-worker-receipt";
export const MAX_IMAGE_GENERATION_WORKER_RECEIPT_BYTES = 512 * 1024;
export const WORKER_RECEIPT_NONCE_PATTERN =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;

const RECEIPT_KEYS = Object.freeze([
  "version",
  "kind",
  "nonce",
  "key",
  "status",
  "outputPath",
  "usedPrompt",
  "error",
]);

const boundedExactString = (value, label, maxLength, { allowEmpty = false } = {}) => {
  if (typeof value !== "string" || value.length > maxLength) {
    throw new Error(`${label}不是受支持的字符串`);
  }
  if (!allowEmpty && !value.trim()) throw new Error(`${label}不能为空`);
  return value;
};

export const getImageGenerationReceiptPaths = (skillRootArg, cacheDirArg = null, { nonce = '' } = {}) => {
  const skillRoot = path.resolve(skillRootArg);
  const currentScreenplayRoot = projectOwnerPath(skillRoot, "screenplay");
  const cacheDir = cacheDirArg
    ? path.resolve(cacheDirArg)
    : projectStorageLayoutVersionForScreenplayRoot(currentScreenplayRoot)
        === PROJECT_STORAGE_LAYOUT_VERSION
      ? currentScreenplayRoot
      : path.join(skillRoot, "cache");
  const workerCacheDir = screenplayStoragePaths(cacheDir).builtinGeneration;
  const claimNonce = cleanText(nonce);
  if (claimNonce && !WORKER_RECEIPT_NONCE_PATTERN.test(claimNonce)) {
    throw new Error('内置出图 claim nonce 无效');
  }
  const claimDirectory = claimNonce ? path.join(workerCacheDir, 'claims', claimNonce) : workerCacheDir;
  return Object.freeze({
    skillRoot,
    cacheDir,
    workerCacheDir,
    claimNonce,
    workerReceiptPath: path.join(claimDirectory, "worker-receipt.json"),
    promptEvidencePath: path.join(claimDirectory, "prompt-evidence.json"),
  });
};

export const ensureImageGenerationReceiptDirectory = async (paths) => {
  await assertSafeOutputPath(paths.skillRoot, paths.cacheDir);
  await fs.mkdir(paths.cacheDir, { recursive: true });
  await assertSafeOutputPath(paths.skillRoot, paths.cacheDir);
  await assertSafeOutputPath(paths.cacheDir, paths.workerCacheDir);
  await fs.mkdir(paths.workerCacheDir, { recursive: true });
  await assertSafeOutputPath(paths.cacheDir, paths.workerCacheDir);
  const receiptDirectory = path.dirname(paths.workerReceiptPath);
  if (path.resolve(receiptDirectory) !== path.resolve(paths.workerCacheDir)) {
    await assertSafeOutputPath(paths.workerCacheDir, receiptDirectory, { targetMayBeMissing: true });
    await fs.mkdir(receiptDirectory, { recursive: true });
    await assertSafeOutputPath(paths.workerCacheDir, receiptDirectory);
  }
  await assertSafeOutputPath(paths.workerCacheDir, paths.workerReceiptPath);
  await assertSafeOutputPath(paths.workerCacheDir, paths.promptEvidencePath);
};

export const imageGenerationWorkerReceiptRelativePath = (paths) =>
  path.relative(paths.skillRoot, paths.workerReceiptPath).split(path.sep).join("/");

export const imageGenerationPromptEvidenceRelativePath = (paths) =>
  path.relative(paths.skillRoot, paths.promptEvidencePath).split(path.sep).join("/");

export const createImageGenerationWorkerReceiptNonce = () => crypto.randomUUID();

export const validateImageGenerationWorkerReceipt = (value) => {
  if (
    !hasExactKeys(value, RECEIPT_KEYS) ||
    value.version !== IMAGE_GENERATION_WORKER_RECEIPT_VERSION ||
    value.kind !== IMAGE_GENERATION_WORKER_RECEIPT_KIND ||
    !WORKER_RECEIPT_NONCE_PATTERN.test(value.nonce) ||
    !cleanText(value.key) ||
    value.key.length > 512 ||
    !["completed", "failed"].includes(value.status)
  ) {
    throw new Error("内置出图 worker receipt 结构无效");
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

export const makeImageGenerationWorkerReceipt = ({
  nonce,
  key,
  status,
  outputPath,
  usedPrompt = "",
  error = "",
}) => validateImageGenerationWorkerReceipt({
  version: IMAGE_GENERATION_WORKER_RECEIPT_VERSION,
  kind: IMAGE_GENERATION_WORKER_RECEIPT_KIND,
  nonce,
  key,
  status,
  outputPath,
  usedPrompt,
  error,
});

export const writeImageGenerationWorkerReceipt = async (paths, value) => {
  const receipt = validateImageGenerationWorkerReceipt(value);
  await ensureImageGenerationReceiptDirectory(paths);
  await writeJsonAtomic(paths.workerReceiptPath, receipt);
  return {
    ...receipt,
    path: paths.workerReceiptPath,
    relativePath: imageGenerationWorkerReceiptRelativePath(paths),
  };
};

export const readImageGenerationWorkerReceipt = async (
  paths,
  { allowMissing = false } = {},
) => {
  await ensureImageGenerationReceiptDirectory(paths);
  let stat;
  try {
    stat = await fs.lstat(paths.workerReceiptPath);
  } catch (error) {
    if (error?.code === "ENOENT" && allowMissing) return null;
    throw error;
  }
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.size <= 0 ||
    stat.size > MAX_IMAGE_GENERATION_WORKER_RECEIPT_BYTES
  ) {
    throw new Error("内置出图 worker receipt 不是安全的普通 JSON 文件");
  }
  return validateImageGenerationWorkerReceipt(
    parseJsonText(
      await fs.readFile(paths.workerReceiptPath, "utf8"),
      "内置出图 worker receipt",
    ),
  );
};

export const assertImageGenerationWorkerReceiptMatchesClaim = ({
  receipt,
  item,
  state,
  requestedStatus,
}) => {
  if (
    receipt.nonce !== state.workerReceiptNonce ||
    receipt.key !== item.key ||
    receipt.status !== requestedStatus ||
    receipt.outputPath !== item.outputPath
  ) {
    throw new Error("worker receipt 不属于当前内置出图 claim");
  }
  return receipt;
};

export const removeImageGenerationWorkerReceipt = async (paths) => {
  await ensureImageGenerationReceiptDirectory(paths);
  try {
    const stat = await fs.lstat(paths.workerReceiptPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error("worker receipt 清理目标不是安全普通文件");
    }
    await fs.unlink(paths.workerReceiptPath);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
};

export const makeHistoricalGalleryImageId = ({ assetKey, sha256 }) => {
  if (!cleanText(assetKey) || !/^[a-f0-9]{64}$/u.test(sha256)) {
    throw new Error("无法为内置出图计算图库 imageId");
  }
  const digest = crypto
    .createHash("sha256")
    .update(assetKey)
    .update("\0")
    .update(sha256)
    .digest("hex");
  const imageId = `img-${digest}`;
  if (!IMAGE_ID_PATTERN.test(imageId)) throw new Error("图库 imageId 计算失败");
  return imageId;
};
