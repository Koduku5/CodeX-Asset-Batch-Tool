import crypto from "node:crypto";

import { MAX_GALLERY_IMAGE_BATCH_ITEMS } from "../../../../src/shared/gallery-batch-contract.mjs";
import { matchesAssetId, sha256 } from "../pipeline_runtime.mjs";

export const IMAGE_REVISION_QUEUE_VERSION = 1;
export const IMAGE_REVISION_PROGRESS_VERSION = 1;
export const IMAGE_REVISION_WORKER_RECEIPT_VERSION = 1;
export const GALLERY_RECEIPT_VERSION = 2;

export const MAX_IMAGE_REVISION_ATTEMPTS = 2;
export const MAX_IMAGE_REVISION_QUEUE_ITEMS = MAX_GALLERY_IMAGE_BATCH_ITEMS;
export const MAX_IMAGE_REVISION_BATCH_ITEMS = MAX_GALLERY_IMAGE_BATCH_ITEMS;
export const MAX_REVISION_INSTRUCTION_CHARS = 20_000;
export const MAX_REVISION_PROMPT_CHARS = 120_000;
export const MAX_WORKER_RECEIPT_BYTES = 512 * 1024;

export const IMAGE_REVISION_ASSET_TYPES = Object.freeze([
  "characters",
  "creatures",
  "extras",
  "scenes",
  "props",
  "external",
]);

export const IMAGE_REVISION_ASSET_FOLDERS = Object.freeze({
  characters: "角色",
  creatures: "生物",
  extras: "群演",
  scenes: "场景",
  props: "道具",
  external: "外部资产",
});

const ASSET_SHEETS = Object.freeze({
  characters: "角色",
  creatures: "生物",
  extras: "群演",
  scenes: "场景",
  props: "道具",
});

export const IMAGE_ID_PATTERN = /^img-[a-f0-9]{64}$/u;
export const REVISION_BATCH_ID_PATTERN = /^rev-batch-[a-f0-9]{32}$/u;
export const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
export const LEGACY_ASSET_ID_PATTERN = /^legacy-[a-f0-9]{16}$/u;

export const createImageId = () => `img-${sha256(crypto.randomBytes(32))}`;
export const createRevisionBatchId = () =>
  `rev-batch-${crypto.randomBytes(16).toString("hex")}`;

export const assertRevisionAssetIdentity = ({ assetKey, assetId, assetType, imageOwner }) => {
  if (!IMAGE_REVISION_ASSET_TYPES.includes(assetType)) {
    throw new Error(`不支持的返修资产类型：${assetType}`);
  }
  const sheetName = ASSET_SHEETS[assetType];
  const galleryIdentity = /^style-[a-f0-9]{32}$/u.test(assetId) && imageOwner?.galleryStyleId === assetId;
  const validIdentity = galleryIdentity || (assetType === "external"
    ? /^external-[a-f0-9]{32}$/u.test(assetId)
    : matchesAssetId(sheetName, assetId, { externalAssetSource: true })
      || LEGACY_ASSET_ID_PATTERN.test(assetId));
  if (!validIdentity) {
    throw new Error(`返修资产 ID 与类型不匹配：${assetType}/${assetId}`);
  }
  if (assetKey !== `${assetType}:${assetId}`) {
    throw new Error(`返修 assetKey 与资产身份不匹配：${assetType}/${assetId}`);
  }
};

export const isIsoDateTime = (value) =>
  typeof value === "string" &&
  value.length >= 20 &&
  Number.isFinite(Date.parse(value));
