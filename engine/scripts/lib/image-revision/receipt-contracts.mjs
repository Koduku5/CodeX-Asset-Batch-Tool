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
  galleryBlobRelativePath,
  galleryReceiptRelativePath,
  ensureImageRevisionCache,
  resolveProjectRelativePath,
  resolveRevisionSourcePath,
  toPosixRelativePath,
  workerReceiptRelativePath,
} from "./paths.mjs";
import {
  assertPreparedGalleryBlobMayPublish,
  discardPreparedGalleryBlob,
  installGalleryBlob,
  installPreparedGalleryBlob,
  prepareGalleryBlob,
} from "./blob-store.mjs";
import {
  makeImageDerivationMetadata,
  validateImageDerivationMetadata,
} from "./derivation-presets.mjs";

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
  const v1Keys = [
    "version", "kind", "imageId", "asset", "parentImageId", "origin",
    "status", "reviewStatus", "outputPath", "usedPrompt", "promptSource",
    "revisionInstruction", "inputFingerprint", "sourceFile", "file", "createdAt",
  ];
  const v2Keys = [...v1Keys, "blobPath"];
  const v2DerivationKeys = [...v2Keys, "derivation"];
  const v2PromptRedrawKeys = [...v2Keys, "promptLineage"];
  const isV1 = value?.version === 1 && hasExactKeys(value, v1Keys);
  const isV2 = value?.version === GALLERY_RECEIPT_VERSION
    && (hasExactKeys(value, v2Keys)
      || hasExactKeys(value, v2DerivationKeys)
      || hasExactKeys(value, v2PromptRedrawKeys));
  if (
    (!isV1 && !isV2) ||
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
    !["generation", "revision", "prompt_redraw", "derivation", "import"].includes(value.origin.kind)
  ) {
    throw new Error("图库图片收据来源无效");
  }
  if (
    ["revision", "prompt_redraw", "derivation"].includes(value.origin.kind) &&
    (
      !IMAGE_ID_PATTERN.test(value.parentImageId) ||
      value.status !== "pending_review" ||
      value.promptSource !== "exact" ||
      value.sourceFile === null
    )
  ) {
    throw new Error("图库返修或衍生收据必须包含父版本、精确提示词和源文件");
  }
  let derivation;
  if (value.origin.kind === "derivation" || (
    value.origin.kind === "revision" && Object.hasOwn(value, "derivation")
  )) {
    try {
      derivation = validateImageDerivationMetadata(value.derivation);
    } catch {
      throw new Error("图库衍生收据元数据无效");
    }
  } else if (Object.hasOwn(value, "derivation")) {
    throw new Error("非衍生图库收据不得包含衍生元数据");
  }
  let promptLineage;
  if (Object.hasOwn(value, "promptLineage")) {
    const lineage = value.promptLineage;
    if (value.origin.kind !== "prompt_redraw"
      || !hasExactKeys(lineage, [
        "basePrompt", "submittedPrompt", "usedPrompt", "source", "diff", "referenceImageIds",
      ])
      || !["historical_prompt", "reconstructed_from_image"].includes(lineage.source)
      || !Array.isArray(lineage.referenceImageIds)
      || lineage.referenceImageIds.length > 4
      || new Set(lineage.referenceImageIds).size !== lineage.referenceImageIds.length
      || lineage.referenceImageIds.some((imageId) => !IMAGE_ID_PATTERN.test(imageId))) {
      throw new Error("Prompt 重绘提示词谱系无效");
    }
    boundedExactString(lineage.basePrompt, "Prompt 重绘 basePrompt", MAX_REVISION_PROMPT_CHARS, {
      allowEmpty: true,
    });
    boundedExactString(lineage.submittedPrompt, "Prompt 重绘 submittedPrompt", MAX_REVISION_PROMPT_CHARS);
    boundedExactString(lineage.usedPrompt, "Prompt 重绘 usedPrompt", MAX_REVISION_PROMPT_CHARS);
    boundedExactString(lineage.diff, "Prompt 重绘 diff", 32_000, { allowEmpty: true });
    if (lineage.usedPrompt !== value.usedPrompt) {
      throw new Error("Prompt 重绘谱系 usedPrompt 与图库实际提示词不一致");
    }
    promptLineage = Object.freeze({ ...lineage, referenceImageIds: [...lineage.referenceImageIds] });
  } else if (value.origin.kind === "prompt_redraw") {
    throw new Error("Prompt 重绘图库收据缺少提示词谱系");
  }
  const outputPath = toPosixRelativePath(value.outputPath, "图库输出路径");
  const sourcePath = value.sourceFile === null
    ? null
    : toPosixRelativePath(value.sourceFile?.path, "图库源图路径");
  boundedExactString(value.usedPrompt, "图库 usedPrompt", MAX_REVISION_PROMPT_CHARS, {
    allowEmpty: value.promptSource === "unavailable",
  });
  boundedExactString(value.revisionInstruction, "图库返修意见", 20_000, {
    allowEmpty: !["revision", "prompt_redraw", "derivation"].includes(value.origin.kind),
  });
  validateFileRecord(value.file, FILE_KEYS, "图库输出文件");
  if (value.sourceFile !== null) validateFileRecord(value.sourceFile, SOURCE_FILE_KEYS, "图库源文件");
  const expectedBlobPaths = new Set([
    galleryBlobRelativePath(value.file.sha256),
    path.posix.join(".ka", "state", "gallery", "blobs", value.file.sha256.slice(0, 2), `${value.file.sha256}.png`),
    path.posix.join("state", "gallery", "blobs", value.file.sha256.slice(0, 2), `${value.file.sha256}.png`),
  ]);
  const blobPath = isV2
    ? toPosixRelativePath(value.blobPath, "图库 blob 路径")
    : null;
  if (isV2 && !expectedBlobPaths.has(blobPath)) {
    throw new Error("图库 blobPath 与输出文件指纹不一致");
  }
  return Object.freeze({
    ...value,
    outputPath,
    ...(isV2 ? { blobPath } : {}),
    ...(derivation ? { derivation } : {}),
    ...(promptLineage ? { promptLineage } : {}),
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
  derivation = null,
  promptLineage = null,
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
  blobPath: galleryBlobRelativePath(file.sha256),
  usedPrompt,
  promptSource,
  revisionInstruction,
  inputFingerprint,
  sourceFile,
  file,
  createdAt,
  ...(derivation ? { derivation } : {}),
  ...(promptLineage ? { promptLineage } : {}),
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
    originKind: item.operation === "derivation"
      ? "derivation"
      : item.operation === "prompt_redraw" ? "prompt_redraw" : "revision",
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
    ...(item.presetSnapshot
      ? {
          derivation: {
            ...makeImageDerivationMetadata({
              presetSnapshot: item.presetSnapshot,
              outputPurpose: item.outputPurpose,
            }),
          },
        }
      : {}),
    ...(item.operation === "prompt_redraw"
      ? {
          promptLineage: {
            basePrompt: item.basePrompt,
            submittedPrompt: item.effectivePrompt,
            usedPrompt,
            source: item.preparation.source,
            diff: item.preparation.diff,
            referenceImageIds: item.promptRedraw.referenceSnapshots.map((reference) => reference.imageId),
          },
        }
      : {}),
  });

const galleryReceiptConflict = (message) => {
  const error = new Error(message);
  error.code = "GALLERY_RECEIPT_CONFLICT";
  error.reasonCode = "GALLERY_RECEIPT_CONFLICT";
  return error;
};

const readExistingGalleryReceipt = async (targetPath) => {
  const raw = await fs.readFile(targetPath, "utf8");
  return validateGalleryReceipt(parseJsonText(raw, "图库图片收据"));
};

const readExistingGalleryReceiptOrConflict = async (targetPath, message) => {
  try {
    return await readExistingGalleryReceipt(targetPath);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "GALLERY_RECEIPT_CONFLICT") {
      throw error;
    }
    const conflict = galleryReceiptConflict(message);
    conflict.cause = error;
    throw conflict;
  }
};

const immutableGalleryReceiptsEqual = (left, right) => (
  canonicalSha256(validateGalleryReceipt(left))
    === canonicalSha256(validateGalleryReceipt(right))
);

const legacyV1ReceiptView = (receipt) => {
  const { blobPath: _blobPath, ...fields } = receipt;
  return { ...fields, version: 1 };
};

const v2ReceiptSemanticView = (receipt) => {
  const { blobPath: _blobPath, ...fields } = receipt;
  return fields;
};

// Compatibility is deliberately one-way for v1: only a persisted,
// validator-approved v1 receipt may satisfy the corresponding current v2
// expectation. Validated v2 receipts also preserve the existing cross-runtime
// storage-layout contract: the three accepted blobPath prefixes are equivalent
// when every other immutable field (including the content hash) is identical.
const existingGalleryReceiptMatchesExpected = (existingValue, expectedValue) => {
  const existing = validateGalleryReceipt(existingValue);
  const expected = validateGalleryReceipt(expectedValue);
  if (existing.version === 1 && expected.version === GALLERY_RECEIPT_VERSION) {
    return canonicalSha256(existing) === canonicalSha256(legacyV1ReceiptView(expected));
  }
  if (existing.version === GALLERY_RECEIPT_VERSION
    && expected.version === GALLERY_RECEIPT_VERSION) {
    return canonicalSha256(v2ReceiptSemanticView(existing))
      === canonicalSha256(v2ReceiptSemanticView(expected));
  }
  return canonicalSha256(existing) === canonicalSha256(expected);
};

const receiptWithBlobPath = (paths, value) => {
  const validatedReceipt = validateGalleryReceipt(value);
  return validatedReceipt.version === GALLERY_RECEIPT_VERSION
    ? Object.freeze({
        ...validatedReceipt,
        blobPath: galleryBlobRelativePath(validatedReceipt.file.sha256, paths),
      })
    : validatedReceipt;
};

const receiptFileIdentity = (info) => Object.freeze({
  dev: info.dev,
  ino: info.ino,
  size: info.size,
  birthtimeMs: info.birthtimeMs,
  ctimeMs: info.ctimeMs,
  mtimeMs: info.mtimeMs,
});

const sameReceiptFileIdentity = (left, right) => (
  left?.dev === right?.dev
  && left?.ino === right?.ino
  && left?.size === right?.size
  && left?.birthtimeMs === right?.birthtimeMs
  && left?.ctimeMs === right?.ctimeMs
  && left?.mtimeMs === right?.mtimeMs
);

const galleryReceiptTarget = (paths, receipt) => (
  path.join(paths.galleryReceiptRoot, `${receipt.imageId}.json`)
);

const ensureGalleryReceiptRoot = async (paths) => {
  const galleryOwnerRoot = path.dirname(paths.galleryRoot);
  for (const [root, directory] of [
    [paths.skillRoot, galleryOwnerRoot],
    [galleryOwnerRoot, paths.galleryRoot],
    [paths.galleryRoot, paths.galleryReceiptRoot],
  ]) {
    await assertSafeOutputPath(root, directory);
    await fs.mkdir(directory, { recursive: true });
    await assertSafeOutputPath(root, directory, { targetMayBeMissing: false });
    const info = await fs.lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error(`图库收据目录不安全：${directory}`);
    }
  }
};

const preflightGalleryReceipt = async (paths, receipt) => {
  await ensureGalleryReceiptRoot(paths);
  const targetPath = galleryReceiptTarget(paths, receipt);
  await assertSafeOutputPath(paths.galleryReceiptRoot, targetPath);
  try {
    const before = await fs.lstat(targetPath);
    if (!before.isFile() || before.isSymbolicLink()) {
      return Object.freeze({
        existed: true,
        identity: receiptFileIdentity(before),
        equivalent: false,
      });
    }
    const existing = await readExistingGalleryReceiptOrConflict(
      targetPath,
      "图库收据已存在但内容无法验证，禁止覆盖",
    );
    const after = await fs.lstat(targetPath);
    const beforeIdentity = receiptFileIdentity(before);
    const afterIdentity = receiptFileIdentity(after);
    if (!sameReceiptFileIdentity(beforeIdentity, afterIdentity)) {
      throw galleryReceiptConflict("图库收据在锁外预检期间发生变化");
    }
    return Object.freeze({
      existed: true,
      identity: afterIdentity,
      equivalent: existingGalleryReceiptMatchesExpected(existing, receipt),
    });
  } catch (error) {
    if (error?.code === "ENOENT") {
      return Object.freeze({ existed: false, identity: null, equivalent: false });
    }
    throw error;
  }
};

const syncDirectoryBestEffort = async (directory) => {
  let handle;
  try {
    handle = await fs.open(directory, "r");
    await handle.sync();
  } catch (error) {
    if (!["EINVAL", "EPERM", "EACCES", "ENOTSUP"].includes(error?.code)) throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
};

export const assertPreparedGalleryReceiptMayPublish = async (paths, preparedPublication) => {
  if (!preparedPublication || typeof preparedPublication !== "object") {
    throw new TypeError("prepared Gallery receipt publication is required");
  }
  const receipt = receiptWithBlobPath(paths, preparedPublication.receipt);
  const targetPath = galleryReceiptTarget(paths, receipt);
  const preflight = preparedPublication.receiptPreflight;
  if (preparedPublication.blobPublication !== null) {
    await assertPreparedGalleryBlobMayPublish(preparedPublication.blobPublication);
  }
  await ensureGalleryReceiptRoot(paths);
  await assertSafeOutputPath(paths.galleryReceiptRoot, targetPath);
  if (preflight?.existed === true) {
    let currentInfo;
    try {
      currentInfo = await fs.lstat(targetPath);
    } catch (error) {
      if (error?.code === "ENOENT") {
        throw galleryReceiptConflict("图库收据在正式提交前消失");
      }
      throw error;
    }
    if (!currentInfo.isFile() || currentInfo.isSymbolicLink()
      || !sameReceiptFileIdentity(receiptFileIdentity(currentInfo), preflight.identity)) {
      throw galleryReceiptConflict("图库收据在正式提交前发生变化");
    }
    const existing = await readExistingGalleryReceiptOrConflict(
      targetPath,
      "图库收据在正式提交前变得无法验证",
    );
    if (!preflight.equivalent || !existingGalleryReceiptMatchesExpected(existing, receipt)) {
      throw galleryReceiptConflict(`图库收据已存在且内容不同，禁止覆盖：${receipt.imageId}`);
    }
    return true;
  }
  try {
    const existing = await readExistingGalleryReceiptOrConflict(
      targetPath,
      "图库收据发生并发占用且内容无法验证",
    );
    if (!existingGalleryReceiptMatchesExpected(existing, receipt)) {
      throw galleryReceiptConflict(`图库收据已存在且内容不同，禁止覆盖：${receipt.imageId}`);
    }
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return true;
    throw error;
  }
};

export const writeGalleryReceiptImmutable = async (
  paths,
  value,
  {
    syncReceiptDirectory = syncDirectoryBestEffort,
    preparedPublication = null,
  } = {},
) => {
  if (typeof syncReceiptDirectory !== "function") {
    throw new TypeError("syncReceiptDirectory must be a function");
  }
  const receipt = receiptWithBlobPath(paths, value);
  if (preparedPublication !== null) {
    await assertPreparedGalleryReceiptMayPublish(paths, preparedPublication);
  }
  const output = resolveProjectRelativePath(paths, receipt.outputPath, "图库输出路径");
  await assertSafeOutputPath(paths.imageOutputRoot, output.absolute, { targetMayBeMissing: false });
  let blob;
  if (preparedPublication === null) {
    blob = await installGalleryBlob({
      paths,
      sourcePath: output.absolute,
      expected: receipt.file,
    });
  } else {
    const preparedReceipt = receiptWithBlobPath(paths, preparedPublication.receipt);
    if (!immutableGalleryReceiptsEqual(preparedReceipt, receipt)
      || preparedReceipt.blobPath !== receipt.blobPath
      || preparedPublication.blobPublication?.target?.relative !== receipt.blobPath) {
      throw new Error("图库回执正式提交与锁外准备结果不一致");
    }
    blob = await installPreparedGalleryBlob(preparedPublication.blobPublication);
  }
  if (receipt.version === GALLERY_RECEIPT_VERSION && receipt.blobPath !== blob.relative) {
    throw new Error("图库回执 blobPath 与已安装 blob 不一致");
  }
  if (receipt.sourceFile) {
    const source = resolveRevisionSourcePath(paths, receipt.sourceFile.path);
    await assertSafeOutputPath(source.allowedRoot, source.absolute, { targetMayBeMissing: false });
  }
  await ensureGalleryReceiptRoot(paths);
  const targetPath = galleryReceiptTarget(paths, receipt);
  await assertSafeOutputPath(paths.galleryReceiptRoot, targetPath);
  try {
    const existing = await readExistingGalleryReceiptOrConflict(
      targetPath,
      `图库收据已存在但内容无法验证，禁止覆盖：${receipt.imageId}`,
    );
    if (existingGalleryReceiptMatchesExpected(existing, receipt)) {
      await syncReceiptDirectory(paths.galleryReceiptRoot);
      return { receipt: existing, path: galleryReceiptRelativePath(paths, receipt.imageId), reused: true };
    }
    throw galleryReceiptConflict(`图库收据已存在且内容不同，禁止覆盖：${receipt.imageId}`);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }

  const tempPath = path.join(
    paths.galleryReceiptRoot,
    `.${receipt.imageId}.${process.pid}.${crypto.randomUUID()}.tmp`,
  );
  let handle;
  let result;
  try {
    handle = await fs.open(tempPath, "wx", 0o600);
    await handle.writeFile(`${JSON.stringify(receipt, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.link(tempPath, targetPath);
    result = { receipt, path: galleryReceiptRelativePath(paths, receipt.imageId), reused: false };
  } catch (error) {
    if (error?.code === "EEXIST") {
      const existing = await readExistingGalleryReceiptOrConflict(
        targetPath,
        `图库收据并发写入后内容无法验证：${receipt.imageId}`,
      );
      if (!existingGalleryReceiptMatchesExpected(existing, receipt)) {
        throw galleryReceiptConflict(`图库收据并发写入内容不同：${receipt.imageId}`);
      }
      result = { receipt: existing, path: galleryReceiptRelativePath(paths, receipt.imageId), reused: true };
    } else {
      throw error;
    }
  } finally {
    await handle?.close().catch(() => {});
    await fs.rm(tempPath, { force: true }).catch(() => {});
  }
  await syncReceiptDirectory(paths.galleryReceiptRoot);
  return result;
};

/**
 * Prepare a hidden content-addressed blob candidate before entering the
 * project gate. Neither the formal blob path nor the immutable receipt is
 * published until writeGalleryReceiptImmutable runs inside the gated commit.
 */
export const prepareGalleryReceiptImmutable = async (
  paths,
  value,
  { sourcePath, publicationId = null } = {},
) => {
  const receipt = receiptWithBlobPath(paths, value);
  if (typeof sourcePath !== "string" || !sourcePath) {
    throw new TypeError("Gallery receipt preparation requires sourcePath");
  }
  const receiptPreflight = await preflightGalleryReceipt(paths, receipt);
  const blobPublication = receiptPreflight.existed && !receiptPreflight.equivalent
    ? null
    : await prepareGalleryBlob({
        paths,
        sourcePath,
        expected: receipt.file,
        publicationId: publicationId ?? receipt.imageId,
      });
  if (receipt.version === GALLERY_RECEIPT_VERSION
    && blobPublication !== null
    && receipt.blobPath !== blobPublication.target.relative) {
    throw new Error("图库回执 blobPath 与锁外准备的 blob 不一致");
  }
  return Object.freeze({
    receipt,
    receiptPreflight,
    blobPublication,
  });
};

export const discardPreparedGalleryReceipt = async (preparedPublication) => {
  await discardPreparedGalleryBlob(preparedPublication?.blobPublication);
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
