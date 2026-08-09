import { join } from 'node:path';

import {
  GALLERY_RELATIVE_ROOT,
  IMAGE_ID_PATTERN,
  RECEIPTS_RELATIVE_ROOT
} from './constants.mjs';
import { GalleryServiceError, fail } from './errors.mjs';
import { listSafeFiles, writeJsonAtomic, writeJsonImmutable } from './persistence.mjs';
import { isObject, normalizeReceipt, receiptsEquivalent } from './receipt-contracts.mjs';
import { ensureSafeDirectory, readSafeJson, readVerifiedPng } from './path-safety.mjs';

export const galleryPaths = (projectRoot) => Object.freeze({
  root: join(projectRoot, ...GALLERY_RELATIVE_ROOT),
  receipts: join(projectRoot, ...RECEIPTS_RELATIVE_ROOT),
  index: join(projectRoot, ...GALLERY_RELATIVE_ROOT, 'index.json'),
  current: join(projectRoot, ...GALLERY_RELATIVE_ROOT, 'current.json')
});

const readReceiptFile = async (projectRoot, file) => {
  if (!file.name.endsWith('.json')) return null;
  let raw;
  try {
    raw = await readSafeJson(projectRoot, file.path);
    const normalized = normalizeReceipt(raw);
    if (file.name !== `${normalized.imageId}.json`) {
      fail('INVALID_GALLERY_RECEIPT', '图库回执文件名与 imageId 不一致', { status: 409 });
    }
    const verified = await readVerifiedPng(projectRoot, normalized.source.path, {
      expected: normalized.source
    });
    return normalizeReceipt(raw, { snapshot: verified.snapshot });
  } catch (error) {
    if (error instanceof GalleryServiceError && [
      'GALLERY_IMAGE_NOT_FOUND',
      'INVALID_GALLERY_IMAGE',
      'GALLERY_IMAGE_CHANGED',
      'INVALID_GALLERY_RECEIPT',
      'GALLERY_DATA_INVALID'
    ].includes(error.code)) return null;
    throw error;
  }
};

export const loadReceipts = async (projectRoot, paths) => {
  const files = await listSafeFiles(projectRoot, paths.receipts);
  const receipts = new Map();
  for (const file of files) {
    const receipt = await readReceiptFile(projectRoot, file);
    if (!receipt) continue;
    if (receipts.has(receipt.imageId)) {
      fail('GALLERY_RECEIPT_CONFLICT', '图库存在重复 imageId', { status: 409 });
    }
    receipts.set(receipt.imageId, receipt);
  }
  return receipts;
};

export const storeImmutableReceipt = async (
  projectRoot,
  paths,
  receipt,
  { beforeWrite = null } = {}
) => {
  const target = join(paths.receipts, `${receipt.imageId}.json`);
  const created = await writeJsonImmutable(projectRoot, target, receipt, { beforeWrite });
  if (created) return receipt;
  const existingRaw = await readSafeJson(projectRoot, target);
  const existing = normalizeReceipt(existingRaw);
  if (!receiptsEquivalent(existing, receipt)) {
    fail('GALLERY_RECEIPT_CONFLICT', '不可变图库回执已存在且内容不同', { status: 409 });
  }
  return existing;
};

const safeCurrentState = async (projectRoot, paths) => {
  try {
    const value = await readSafeJson(projectRoot, paths.current, { optional: true });
    if (!isObject(value) || value.version !== 1 || !isObject(value.currentByAsset)
      || !Array.isArray(value.approvedImageIds)) return null;
    return value;
  } catch (error) {
    if (error instanceof GalleryServiceError && [
      'GALLERY_DATA_INVALID', 'GALLERY_DATA_UNSAFE', 'GALLERY_DATA_CHANGED'
    ].includes(error.code)) return null;
    throw error;
  }
};

const chooseInitialCurrent = (versions) => {
  const explicitlyCurrent = versions.filter((receipt) => receipt.storedStatus === 'current');
  const candidates = explicitlyCurrent.length ? explicitlyCurrent : versions;
  return [...candidates].sort((left, right) => (
    Date.parse(left.createdAt) - Date.parse(right.createdAt)
    || left.imageId.localeCompare(right.imageId)
  ))[0]?.imageId ?? null;
};

const pruneOrphans = (receipts) => {
  let changed = true;
  while (changed) {
    changed = false;
    for (const [imageId, receipt] of receipts) {
      if (!receipt.parentImageId) continue;
      const parent = receipts.get(receipt.parentImageId);
      if (!parent || parent.assetKey !== receipt.assetKey) {
        receipts.delete(imageId);
        changed = true;
      }
    }
  }
};

export const buildAndStoreIndex = async (
  projectRoot,
  paths,
  receipts,
  nowIso,
  { beforeWrite = null } = {}
) => {
  pruneOrphans(receipts);
  const saved = await safeCurrentState(projectRoot, paths);
  const approved = new Set((saved?.approvedImageIds ?? []).filter((id) => IMAGE_ID_PATTERN.test(id)));
  const grouped = new Map();
  for (const receipt of receipts.values()) {
    if (!grouped.has(receipt.assetKey)) grouped.set(receipt.assetKey, []);
    grouped.get(receipt.assetKey).push(receipt);
  }
  const currentByAsset = {};
  for (const [assetKey, versions] of grouped) {
    const requested = saved?.currentByAsset?.[assetKey];
    currentByAsset[assetKey] = versions.some((item) => item.imageId === requested)
      ? requested
      : chooseInitialCurrent(versions);
  }
  const currentState = {
    version: 1,
    updatedAt: nowIso,
    currentByAsset,
    approvedImageIds: [...approved].filter((id) => receipts.has(id)).sort()
  };
  const index = {
    version: 1,
    rebuiltAt: nowIso,
    currentByAsset,
    approvedImageIds: currentState.approvedImageIds,
    receipts: [...receipts.values()].sort((left, right) => (
      left.assetKey.localeCompare(right.assetKey)
      || Date.parse(left.createdAt) - Date.parse(right.createdAt)
      || left.imageId.localeCompare(right.imageId)
    ))
  };
  await writeJsonAtomic(projectRoot, paths.current, currentState, { beforeWrite });
  await writeJsonAtomic(projectRoot, paths.index, index, { beforeWrite });
  return index;
};

export const prepareGalleryStorage = async (
  projectRoot,
  { beforeWrite = null } = {}
) => {
  const paths = galleryPaths(projectRoot);
  await ensureSafeDirectory(projectRoot, paths.receipts, { beforeCreate: beforeWrite });
  return paths;
};

export const updateCurrentState = async (
  projectRoot,
  paths,
  index,
  receipt,
  nowIso,
  { beforeWrite = null } = {}
) => {
  const approved = new Set(index.approvedImageIds);
  approved.add(receipt.imageId);
  const currentState = {
    version: 1,
    updatedAt: nowIso,
    currentByAsset: { ...index.currentByAsset, [receipt.assetKey]: receipt.imageId },
    approvedImageIds: [...approved].sort()
  };
  await writeJsonAtomic(projectRoot, paths.current, currentState, { beforeWrite });
  return currentState;
};
