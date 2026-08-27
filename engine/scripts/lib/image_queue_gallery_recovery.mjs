import fs from "node:fs/promises";
import path from "node:path";

import {
  assertSafeOutputPath,
  attemptEntryFor,
  cleanText,
  isObject,
  normalizeAttemptLedger,
  parseJsonText,
  readValidatedPngInfo,
  resolveImageOutputPath,
} from "./pipeline_runtime.mjs";
import {
  makeGenerationAssetIdentity,
} from "./image-job/gallery-receipt.mjs";
import { validateFinalBuiltinRequest } from "./image-job/final-request.mjs";
import { MAX_WORKER_RECEIPT_BYTES } from "./image-revision/constants.mjs";
import { getImageRevisionPaths } from "./image-revision/paths.mjs";
import { validateGalleryReceipt } from "./image-revision/receipt-contracts.mjs";

const NON_RECOVERABLE_STATUSES = new Set(["generating", "failed"]);
const IMAGE_ID_PATTERN = /^img-[a-f0-9]{64}$/u;
const MAX_TRASH_STATE_BYTES = 16 * 1024 * 1024;

const loadTrashedImageIds = async (paths) => {
  const target = path.join(paths.galleryRoot, "trash-state.v1.json");
  try {
    await assertSafeOutputPath(paths.galleryRoot, target, { targetMayBeMissing: false });
    const info = await fs.lstat(target);
    if (!info.isFile() || info.isSymbolicLink() || info.size <= 0
      || info.size > MAX_TRASH_STATE_BYTES) return null;
    const state = parseJsonText(await fs.readFile(target, "utf8"), "图库回收站状态");
    if (!isObject(state) || state.version !== 1 || !Array.isArray(state.entries)) return null;
    const imageIds = [];
    for (const entry of state.entries) {
      if (!isObject(entry) || !Array.isArray(entry.imageIds)
        || entry.imageIds.some((imageId) => !IMAGE_ID_PATTERN.test(imageId))) return null;
      imageIds.push(...entry.imageIds);
    }
    if (new Set(imageIds).size !== imageIds.length) return null;
    return new Set(imageIds);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.message?.includes("输出根目录不存在")) {
      return new Set();
    }
    return null;
  }
};

const fileRecordMatches = (actual, expected) => Boolean(
  actual
  && actual.sha256 === expected.sha256
  && actual.size === expected.size
  && actual.width === expected.width
  && actual.height === expected.height,
);

const readSafeGalleryReceipt = async (receiptRoot, entry) => {
  if (!entry.isFile() || !/^img-[a-f0-9]{64}\.json$/u.test(entry.name)) return null;
  const target = path.join(receiptRoot, entry.name);
  const before = await fs.lstat(target);
  if (
    !before.isFile()
    || before.isSymbolicLink()
    || before.size <= 0
    || before.size > MAX_WORKER_RECEIPT_BYTES
  ) {
    return null;
  }
  const raw = await fs.readFile(target, "utf8");
  const after = await fs.lstat(target);
  if (
    !after.isFile()
    || after.isSymbolicLink()
    || after.dev !== before.dev
    || after.ino !== before.ino
    || after.size !== before.size
    || after.mtimeMs !== before.mtimeMs
  ) {
    return null;
  }
  const receipt = validateGalleryReceipt(parseJsonText(raw, `图库回执 ${entry.name}`));
  if (entry.name !== `${receipt.imageId}.json`) return null;
  return { receipt, target };
};

const loadGenerationReceiptsByAsset = async (paths) => {
  const trashedImageIds = await loadTrashedImageIds(paths);
  if (trashedImageIds === null) {
    return { byAsset: new Map(), skippedInvalidReceipts: 1 };
  }
  let entries;
  try {
    await assertSafeOutputPath(paths.galleryRoot, paths.galleryReceiptRoot, {
      targetMayBeMissing: false,
    });
    entries = await fs.readdir(paths.galleryReceiptRoot, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT" || error?.message?.includes("输出根目录不存在")) {
      return { byAsset: new Map(), skippedInvalidReceipts: 0 };
    }
    throw error;
  }

  const byAsset = new Map();
  let skippedInvalidReceipts = 0;
  for (const entry of entries) {
    let loaded;
    try {
      loaded = await readSafeGalleryReceipt(paths.galleryReceiptRoot, entry);
    } catch {
      skippedInvalidReceipts += 1;
      continue;
    }
    if (!loaded) continue;
    const { receipt } = loaded;
    if (trashedImageIds.has(receipt.imageId)) continue;
    if (
      receipt.status !== "current"
      || receipt.origin.backend !== "builtin"
      || receipt.origin.kind !== "generation"
      || receipt.promptSource !== "exact"
    ) {
      continue;
    }
    if (!byAsset.has(receipt.asset.key)) byAsset.set(receipt.asset.key, []);
    byAsset.get(receipt.asset.key).push(loaded);
  }
  return { byAsset, skippedInvalidReceipts };
};

const matchingReceiptsForItem = (item, candidates) => {
  if (!validateFinalBuiltinRequest(item?.builtinRequest)) return [];
  const asset = makeGenerationAssetIdentity(item);
  return candidates.filter(({ receipt }) => (
    receipt.asset.key === asset.key
    && receipt.asset.id === asset.id
    && receipt.asset.name === asset.name
    && receipt.asset.type === asset.type
    && receipt.inputFingerprint === item.inputFingerprint
    && receipt.outputPath === item.outputPath
    && receipt.usedPrompt === item.builtinRequest.prompt
  ));
};

const makeRecoveredCompletedState = ({ item, prior, receipt, receiptPath, snapshot, skillRoot }) => {
  const updatedAt = receipt.createdAt;
  const attemptLedger = normalizeAttemptLedger(prior);
  const priorAttempt = attemptEntryFor(
    attemptLedger,
    "builtin",
    item.builtinRequest.promptFingerprint,
  );
  attemptLedger.builtin = {
    ...priorAttempt,
    attempts: Math.max(1, priorAttempt.attempts),
    lastError: "",
    updatedAt,
  };
  return {
    status: "completed",
    backend: "builtin",
    attempts: attemptLedger.builtin.attempts,
    outputPath: item.outputPath,
    error: "",
    updatedAt,
    inputFingerprint: item.inputFingerprint,
    assetFingerprint: item.assetFingerprint,
    assetInputFingerprint: item.assetInputFingerprint,
    builtinPromptFingerprint: item.builtinRequest.promptFingerprint,
    file: {
      sha256: snapshot.sha256,
      size: snapshot.size,
      width: snapshot.width,
      height: snapshot.height,
    },
    galleryReceiptPath: path.relative(skillRoot, receiptPath).split(path.sep).join("/"),
    attemptLedger,
  };
};

export const recoverCompletedBuiltinProgressFromGallery = async ({
  skillRoot,
  items,
  progressItems,
}) => {
  const paths = getImageRevisionPaths(skillRoot);
  const nextItems = { ...progressItems };
  const { byAsset, skippedInvalidReceipts } = await loadGenerationReceiptsByAsset(paths);
  const recoveredKeys = [];
  const invalidatedKeys = [];

  const invalidateCompleted = (item, prior) => {
    if (cleanText(prior?.status) !== "completed") return;
    const attemptLedger = normalizeAttemptLedger(prior);
    const current = attemptEntryFor(
      attemptLedger,
      "builtin",
      item.builtinRequest.promptFingerprint,
    );
    attemptLedger.builtin = {
      ...current,
      attempts: 0,
      lastError: "",
      updatedAt: "",
    };
    nextItems[item.key] = { attemptLedger };
    invalidatedKeys.push(item.key);
  };

  for (const item of items) {
    const prior = nextItems[item.key];
    if (NON_RECOVERABLE_STATUSES.has(cleanText(prior?.status))) continue;
    if (!isObject(prior) || !validateFinalBuiltinRequest(item?.builtinRequest)) continue;

    const asset = makeGenerationAssetIdentity(item);
    const matching = matchingReceiptsForItem(item, byAsset.get(asset.key) ?? []);
    if (!matching.length) {
      invalidateCompleted(item, prior);
      continue;
    }

    const output = resolveImageOutputPath(skillRoot, paths.imageOutputRoot, item.outputPath);
    let snapshot;
    try {
      await assertSafeOutputPath(paths.imageOutputRoot, output.absolute, {
        targetMayBeMissing: false,
      });
      snapshot = await readValidatedPngInfo(output.absolute);
    } catch (error) {
      if (error?.code === "ENOENT" || error?.message?.includes("输出根目录不存在")) {
        invalidateCompleted(item, prior);
        continue;
      }
      throw error;
    }
    if (!snapshot) {
      invalidateCompleted(item, prior);
      continue;
    }

    const exact = matching
      .filter(({ receipt }) => fileRecordMatches(snapshot, receipt.file))
      .sort((left, right) => (
        Date.parse(right.receipt.createdAt) - Date.parse(left.receipt.createdAt)
        || right.receipt.imageId.localeCompare(left.receipt.imageId)
      ))[0];
    if (!exact) {
      invalidateCompleted(item, prior);
      continue;
    }

    nextItems[item.key] = makeRecoveredCompletedState({
      item,
      prior,
      receipt: exact.receipt,
      receiptPath: exact.target,
      snapshot,
      skillRoot,
    });
    recoveredKeys.push(item.key);
  }

  return {
    items: nextItems,
    recoveredKeys,
    invalidatedKeys,
    skippedInvalidReceipts,
  };
};
