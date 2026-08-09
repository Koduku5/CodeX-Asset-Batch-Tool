import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import {
  assertSafeOutputPath,
  canonicalSha256,
  hasExactKeys,
  isObject,
  parseJsonText,
  writeJsonAtomic,
} from "../pipeline_runtime.mjs";
import {
  GALLERY_RECEIPT_VERSION,
  IMAGE_ID_PATTERN,
  IMAGE_REVISION_ASSET_TYPES,
  IMAGE_REVISION_WORKER_RECEIPT_VERSION,
  MAX_REVISION_PROMPT_CHARS,
  MAX_WORKER_RECEIPT_BYTES,
  SHA256_PATTERN,
  isIsoDateTime,
} from "./constants.mjs";
import {
  galleryReceiptRelativePath,
  ensureImageRevisionCache,
  resolveProjectRelativePath,
  toPosixRelativePath,
  workerReceiptRelativePath,
} from "./paths.mjs";

export const IMAGE_REVISION_WORKER_RECEIPT_KIND = "image-revision-worker-receipt";
export const GALLERY_RECEIPT_KIND = "gallery-image-receipt";
export const GALLERY_RECEIPT_BACKENDS = Object.freeze(["builtin", "api", "imported", "other"]);
export const GALLERY_PROMPT_SOURCES = Object.freeze(["exact", "reconstructed", "unavailable"]);
export const WORKER_RECEIPT_NONCE_PATTERN =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;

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

const boundedExactString = (value, label, maxLength, { allowEmpty = false } = {}) => {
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

const FILE_KEYS = Object.freeze(["sha256", "size", "width", "height"]);
const SOURCE_FILE_KEYS = Object.freeze(["path", ...FILE_KEYS]);

const validateFileRecord = (value, keys, label) => {
  if (!hasExactKeys(value, keys) || !SHA256_PATTERN.test(value.sha256)) {
    throw new Error(`${label}指纹结构无效`);
  }
  for (const field of ["size", "width", "height"]) {
    if (!Number.isSafeInteger(value[field]) || value[field] <= 0) {
      throw new Error(`${label}${field} 无效`);
    }
  }
  return value;
};

export const validateGalleryReceipt = (value) => {
  const keys = [
    "version", "kind", "imageId", "asset", "parentImageId", "origin",
    "status", "reviewStatus", "outputPath", "usedPrompt", "promptSource",
    "revisionInstruction", "inputFingerprint", "sourceFile", "file", "createdAt",
  ];
  if (
    !hasExactKeys(value, keys) ||
    value.version !== GALLERY_RECEIPT_VERSION ||
    value.kind !== GALLERY_RECEIPT_KIND ||
    !IMAGE_ID_PATTERN.test(value.imageId) ||
    !(value.parentImageId === null || IMAGE_ID_PATTERN.test(value.parentImageId)) ||
    !["current", "pending_review"].includes(value.status) ||
    value.reviewStatus !== value.status ||
    !GALLERY_PROMPT_SOURCES.includes(value.promptSource) ||
    !SHA256_PATTERN.test(value.inputFingerprint) ||
    !isIsoDateTime(value.createdAt)
  ) {
    throw new Error("图库图片收据结构无效");
  }
  if (
    !hasExactKeys(value.asset, ["key", "id", "name", "type"]) ||
    !value.asset.key?.trim() ||
    !value.asset.id?.trim() ||
    !value.asset.name?.trim() ||
    !IMAGE_REVISION_ASSET_TYPES.includes(value.asset.type) ||
    value.asset.key !== `${value.asset.type}:${value.asset.id}`
  ) {
    throw new Error("图库图片收据资产信息无效");
  }
  if (
    !hasExactKeys(value.origin, ["backend", "kind"]) ||
    !GALLERY_RECEIPT_BACKENDS.includes(value.origin.backend) ||
    !["generation", "revision", "import"].includes(value.origin.kind)
  ) {
    throw new Error("图库图片收据来源无效");
  }
  if (
    value.origin.kind === "revision" &&
    (
      !IMAGE_ID_PATTERN.test(value.parentImageId) ||
      value.status !== "pending_review" ||
      value.promptSource !== "exact" ||
      value.sourceFile === null
    )
  ) {
    throw new Error("图库返修收据必须包含父版本、精确提示词和源文件");
  }
  const outputPath = toPosixRelativePath(value.outputPath, "图库输出路径");
  const sourcePath = value.sourceFile === null
    ? null
    : toPosixRelativePath(value.sourceFile?.path, "图库源图路径");
  boundedExactString(value.usedPrompt, "图库 usedPrompt", MAX_REVISION_PROMPT_CHARS, {
    allowEmpty: value.promptSource === "unavailable",
  });
  boundedExactString(value.revisionInstruction, "图库返修意见", 20_000, {
    allowEmpty: value.origin.kind !== "revision",
  });
  validateFileRecord(value.file, FILE_KEYS, "图库输出文件");
  if (value.sourceFile !== null) validateFileRecord(value.sourceFile, SOURCE_FILE_KEYS, "图库源文件");
  return Object.freeze({
    ...value,
    outputPath,
    sourceFile: sourcePath === null ? null : { ...value.sourceFile, path: sourcePath },
  });
};

export const makeGalleryImageReceipt = ({
  imageId,
  asset,
  parentImageId = null,
  backend,
  originKind = "generation",
  status = "current",
  outputPath,
  usedPrompt = "",
  promptSource,
  revisionInstruction = "",
  inputFingerprint,
  sourceFile = null,
  file,
  createdAt,
}) => validateGalleryReceipt({
  version: GALLERY_RECEIPT_VERSION,
  kind: GALLERY_RECEIPT_KIND,
  imageId,
  asset,
  parentImageId,
  origin: { backend, kind: originKind },
  status,
  reviewStatus: status,
  outputPath,
  usedPrompt,
  promptSource,
  revisionInstruction,
  inputFingerprint,
  sourceFile,
  file,
  createdAt,
});

export const makeGalleryReceipt = ({ item, sourceSnapshot, outputSnapshot, usedPrompt, createdAt }) =>
  makeGalleryImageReceipt({
    imageId: item.imageId,
    asset: {
      key: item.assetKey,
      id: item.assetId,
      name: item.assetName,
      type: item.assetType,
    },
    parentImageId: item.parentImageId,
    backend: "builtin",
    originKind: "revision",
    status: "pending_review",
    outputPath: item.outputPath,
    usedPrompt,
    promptSource: "exact",
    revisionInstruction: item.revisionInstruction,
    inputFingerprint: item.inputFingerprint,
    sourceFile: {
      path: item.sourcePath,
      sha256: sourceSnapshot.sha256,
      size: sourceSnapshot.size,
      width: sourceSnapshot.width,
      height: sourceSnapshot.height,
    },
    file: {
      sha256: outputSnapshot.sha256,
      size: outputSnapshot.size,
      width: outputSnapshot.width,
      height: outputSnapshot.height,
    },
    createdAt,
  });

const readExistingGalleryReceipt = async (targetPath) => {
  const raw = await fs.readFile(targetPath, "utf8");
  return validateGalleryReceipt(parseJsonText(raw, "图库图片收据"));
};

export const writeGalleryReceiptImmutable = async (paths, value) => {
  const receipt = validateGalleryReceipt(value);
  const output = resolveProjectRelativePath(paths, receipt.outputPath, "图库输出路径");
  await assertSafeOutputPath(paths.imageOutputRoot, output.absolute, { targetMayBeMissing: false });
  if (receipt.sourceFile) {
    const source = resolveProjectRelativePath(paths, receipt.sourceFile.path, "图库源图路径");
    await assertSafeOutputPath(paths.imageOutputRoot, source.absolute, { targetMayBeMissing: false });
  }
  await assertSafeOutputPath(paths.cacheDir, paths.galleryReceiptRoot);
  await fs.mkdir(paths.galleryReceiptRoot, { recursive: true });
  await assertSafeOutputPath(paths.cacheDir, paths.galleryReceiptRoot);
  const targetPath = path.join(paths.galleryReceiptRoot, `${receipt.imageId}.json`);
  await assertSafeOutputPath(paths.galleryReceiptRoot, targetPath);
  try {
    const existing = await readExistingGalleryReceipt(targetPath);
    if (canonicalSha256(existing) === canonicalSha256(receipt)) {
      return { receipt: existing, path: galleryReceiptRelativePath(paths, receipt.imageId), reused: true };
    }
    throw new Error(`图库收据已存在且内容不同，禁止覆盖：${receipt.imageId}`);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }

  const tempPath = path.join(
    paths.galleryReceiptRoot,
    `.${receipt.imageId}.${process.pid}.${crypto.randomUUID()}.tmp`,
  );
  let handle;
  try {
    handle = await fs.open(tempPath, "wx", 0o600);
    await handle.writeFile(`${JSON.stringify(receipt, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.link(tempPath, targetPath);
  } catch (error) {
    if (error?.code === "EEXIST") {
      const existing = await readExistingGalleryReceipt(targetPath);
      if (canonicalSha256(existing) !== canonicalSha256(receipt)) {
        throw new Error(`图库收据并发写入内容不同：${receipt.imageId}`);
      }
      return { receipt: existing, path: galleryReceiptRelativePath(paths, receipt.imageId), reused: true };
    }
    throw error;
  } finally {
    await handle?.close().catch(() => {});
    await fs.rm(tempPath, { force: true }).catch(() => {});
  }
  return { receipt, path: galleryReceiptRelativePath(paths, receipt.imageId), reused: false };
};

export const removeWorkerReceipt = async (paths) => {
  await ensureImageRevisionCache(paths);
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
