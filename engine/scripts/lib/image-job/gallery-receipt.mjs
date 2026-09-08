import crypto from "node:crypto";
import fs from "node:fs/promises";

import {
  assertSafeOutputPath,
  cleanText,
  readValidatedPngInfo,
} from "../pipeline_runtime.mjs";
import { getImageRevisionPaths } from "../image-revision/paths.mjs";
import {
  assertPreparedGalleryReceiptMayPublish,
  discardPreparedGalleryReceipt,
  makeGalleryImageReceipt,
  prepareGalleryReceiptImmutable,
  writeGalleryReceiptImmutable,
} from "../image-revision/receipt-contracts.mjs";
import { WORKER_RECEIPT_NONCE_PATTERN } from "./worker-receipt.mjs";

const SHEET_TO_GALLERY_TYPE = Object.freeze({
  角色: "characters",
  生物: "creatures",
  群演: "extras",
  场景: "scenes",
  道具: "props",
});

export const makeGenerationAssetIdentity = (item) => {
  const type = SHEET_TO_GALLERY_TYPE[cleanText(item?.sheetName)];
  const id = cleanText(item?.assetId);
  const name = cleanText(item?.assetName);
  if (!type || !id || !name) throw new Error("普通出图缺少有效的图库资产身份");
  return Object.freeze({ key: `${type}:${id}`, id, name, type });
};

export const makeGenerationGalleryImageId = ({
  assetKey,
  sha256,
  backend,
  generationIdentity,
}) => {
  const key = cleanText(assetKey);
  const digest = cleanText(sha256).toLowerCase();
  const backendValue = cleanText(backend);
  const identity = cleanText(generationIdentity);
  if (
    !key ||
    !/^[a-f0-9]{64}$/u.test(digest) ||
    backendValue !== "builtin" ||
    !WORKER_RECEIPT_NONCE_PATTERN.test(identity)
  ) {
    throw new Error("普通出图缺少稳定的图库生成事件身份");
  }
  return `img-${crypto
    .createHash("sha256")
    .update("gallery-generation-v1")
    .update("\0")
    .update(backendValue)
    .update("\0")
    .update(key)
    .update("\0")
    .update(digest)
    .update("\0")
    .update(identity)
    .digest("hex")}`;
};

export const makeGenerationGalleryReceipt = ({
  item,
  outputSnapshot,
  usedPrompt,
  backend,
  generationIdentity,
}) => {
  const asset = makeGenerationAssetIdentity(item);
  const createdAt = new Date(outputSnapshot.mtimeMs).toISOString();
  return makeGalleryImageReceipt({
    imageId: makeGenerationGalleryImageId({
      assetKey: asset.key,
      sha256: outputSnapshot.sha256,
      backend,
      generationIdentity,
    }),
    asset,
    parentImageId: null,
    backend,
    originKind: "generation",
    status: item.generationEpoch ? "pending_review" : "current",
    outputPath: item.outputPath,
    usedPrompt,
    promptSource: "exact",
    inputFingerprint: item.inputFingerprint,
    file: {
      sha256: outputSnapshot.sha256,
      size: outputSnapshot.size,
      width: outputSnapshot.width,
      height: outputSnapshot.height,
    },
    createdAt,
  });
};

export const writeGenerationGalleryReceipt = async ({
  skillRoot,
  item,
  outputSnapshot,
  usedPrompt,
  backend,
  generationIdentity,
  preparedPublication = null,
}) => {
  const paths = getImageRevisionPaths(skillRoot);
  return writeGalleryReceiptImmutable(
    paths,
    makeGenerationGalleryReceipt({
      item,
      outputSnapshot,
      usedPrompt,
      backend,
      generationIdentity,
    }),
    { preparedPublication },
  );
};

export const prepareGenerationGalleryReceipt = async ({
  skillRoot,
  item,
  outputSnapshot,
  usedPrompt,
  backend,
  generationIdentity,
  publicationSourcePath,
  publicationId = generationIdentity,
}) => {
  const paths = getImageRevisionPaths(skillRoot);
  return prepareGalleryReceiptImmutable(
    paths,
    makeGenerationGalleryReceipt({
      item,
      outputSnapshot,
      usedPrompt,
      backend,
      generationIdentity,
    }),
    { sourcePath: publicationSourcePath, publicationId },
  );
};

export const discardPreparedGenerationGalleryReceipt = discardPreparedGalleryReceipt;

export const assertPreparedGenerationGalleryReceiptMayPublish = ({
  skillRoot,
  preparedPublication,
}) => assertPreparedGalleryReceiptMayPublish(
  getImageRevisionPaths(skillRoot),
  preparedPublication,
);

export const removeFailedGenerationOutput = async ({
  imageOutputRoot,
  outputPath,
  outputBaseline,
  preserveValidOutput = false,
}) => {
  if (
    outputBaseline === null ||
    typeof outputBaseline !== "object" ||
    Array.isArray(outputBaseline) ||
    Object.keys(outputBaseline).length !== 1 ||
    outputBaseline.exists !== false
  ) {
    throw new Error("失败输出清理要求可信且原本不存在的输出基线");
  }
  await assertSafeOutputPath(imageOutputRoot, outputPath);
  try {
    const before = await fs.lstat(outputPath);
    if (!before.isFile() || before.isSymbolicLink()) {
      throw new Error("失败的内置出图输出不是安全普通文件，禁止自动清理");
    }
    if (await readValidatedPngInfo(outputPath)) {
      if (preserveValidOutput) return false;
      throw new Error("内置出图输出已是有效 PNG，禁止按失败输出自动清理");
    }
    const current = await fs.lstat(outputPath);
    if (
      !current.isFile() ||
      current.isSymbolicLink() ||
      current.dev !== before.dev ||
      current.ino !== before.ino ||
      current.size !== before.size ||
      current.mtimeMs !== before.mtimeMs
    ) {
      throw new Error("失败的内置出图输出在校验期间发生变化，禁止自动清理");
    }
    await fs.unlink(outputPath);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
};
