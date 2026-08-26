import { GALLERY_TYPES, IMAGE_ID_PATTERN } from './constants.mjs';
import { fail } from './errors.mjs';
import { readSafeJson } from './path-safety.mjs';
import { writeJsonAtomic } from './persistence.mjs';
import { cleanText, isObject, makeAssetKey } from './receipt-contracts.mjs';

const FORMAL_TYPES = new Set(GALLERY_TYPES.filter((type) => type !== 'external'));
const EXTERNAL_ASSET_KEY = /^external:external-[a-f0-9]{32}$/u;
const DELETION_ID = /^gallery-delete-[a-f0-9]{32}$/u;

export const emptyBindingState = () => Object.freeze({
  version: 1,
  updatedAt: null,
  bindings: Object.freeze([])
});

export const emptyTrashState = () => Object.freeze({
  version: 1,
  updatedAt: null,
  entries: Object.freeze([])
});

const validDate = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value));

const normalizeBinding = (value) => {
  if (!isObject(value)
    || !EXTERNAL_ASSET_KEY.test(cleanText(value.externalAssetKey))
    || !FORMAL_TYPES.has(cleanText(value.targetAssetType))
    || !cleanText(value.targetAssetId)
    || !cleanText(value.targetAssetName)
    || cleanText(value.targetAssetKey) !== makeAssetKey(
      cleanText(value.targetAssetType), cleanText(value.targetAssetId)
    )
    || !validDate(value.boundAt)
    || !validDate(value.updatedAt)) {
    fail('GALLERY_BINDING_STATE_INVALID', '图库外部资产绑定状态无效', { status: 409 });
  }
  return Object.freeze({
    externalAssetKey: cleanText(value.externalAssetKey),
    targetAssetKey: cleanText(value.targetAssetKey),
    targetAssetId: cleanText(value.targetAssetId),
    targetAssetName: cleanText(value.targetAssetName),
    targetAssetType: cleanText(value.targetAssetType),
    boundAt: new Date(value.boundAt).toISOString(),
    updatedAt: new Date(value.updatedAt).toISOString()
  });
};

const normalizeTrashEntry = (value) => {
  if (!isObject(value)
    || !DELETION_ID.test(cleanText(value.deletionId))
    || !['branch', 'asset'].includes(value.scope)
    || !Array.isArray(value.imageIds)
    || !value.imageIds.length
    || new Set(value.imageIds).size !== value.imageIds.length
    || value.imageIds.some((imageId) => !IMAGE_ID_PATTERN.test(imageId))
    || !validDate(value.deletedAt)
    || !validDate(value.purgeAt)
    || Date.parse(value.purgeAt) <= Date.parse(value.deletedAt)
    || !cleanText(value.assetKey)
    || !cleanText(value.assetId)
    || !cleanText(value.assetName)
    || !GALLERY_TYPES.includes(cleanText(value.assetType))) {
    fail('GALLERY_TRASH_STATE_INVALID', '图库回收站状态无效', { status: 409 });
  }
  const previousCurrentImageId = value.previousCurrentImageId === null
    ? null
    : cleanText(value.previousCurrentImageId);
  if (previousCurrentImageId !== null && !IMAGE_ID_PATTERN.test(previousCurrentImageId)) {
    fail('GALLERY_TRASH_STATE_INVALID', '图库回收站原主图编号无效', { status: 409 });
  }
  return Object.freeze({
    deletionId: cleanText(value.deletionId),
    scope: value.scope,
    imageIds: Object.freeze([...value.imageIds]),
    assetKey: cleanText(value.assetKey),
    assetId: cleanText(value.assetId),
    assetName: cleanText(value.assetName),
    assetType: cleanText(value.assetType),
    previousCurrentImageId,
    deletedAt: new Date(value.deletedAt).toISOString(),
    purgeAt: new Date(value.purgeAt).toISOString()
  });
};

export const normalizeBindingState = (value) => {
  if (value === null || value === undefined) return emptyBindingState();
  if (!isObject(value) || value.version !== 1 || !Array.isArray(value.bindings)
    || (value.updatedAt !== null && !validDate(value.updatedAt))) {
    fail('GALLERY_BINDING_STATE_INVALID', '图库外部资产绑定状态结构无效', { status: 409 });
  }
  const bindings = value.bindings.map(normalizeBinding);
  if (new Set(bindings.map((item) => item.externalAssetKey)).size !== bindings.length) {
    fail('GALLERY_BINDING_STATE_INVALID', '同一外部资产存在重复绑定', { status: 409 });
  }
  return Object.freeze({
    version: 1,
    updatedAt: value.updatedAt === null ? null : new Date(value.updatedAt).toISOString(),
    bindings: Object.freeze(bindings)
  });
};

export const normalizeTrashState = (value) => {
  if (value === null || value === undefined) return emptyTrashState();
  if (!isObject(value) || value.version !== 1 || !Array.isArray(value.entries)
    || (value.updatedAt !== null && !validDate(value.updatedAt))) {
    fail('GALLERY_TRASH_STATE_INVALID', '图库回收站状态结构无效', { status: 409 });
  }
  const entries = value.entries.map(normalizeTrashEntry);
  if (new Set(entries.map((item) => item.deletionId)).size !== entries.length) {
    fail('GALLERY_TRASH_STATE_INVALID', '图库回收站存在重复删除操作', { status: 409 });
  }
  const imageIds = entries.flatMap((item) => item.imageIds);
  if (new Set(imageIds).size !== imageIds.length) {
    fail('GALLERY_TRASH_STATE_INVALID', '同一图库图片存在重复回收记录', { status: 409 });
  }
  return Object.freeze({
    version: 1,
    updatedAt: value.updatedAt === null ? null : new Date(value.updatedAt).toISOString(),
    entries: Object.freeze(entries)
  });
};

export const loadGalleryLifecycleState = async (projectRoot, paths) => {
  const [bindings, trash] = await Promise.all([
    readSafeJson(projectRoot, paths.bindings, { optional: true }),
    readSafeJson(projectRoot, paths.trash, { optional: true })
  ]);
  return Object.freeze({
    bindings: normalizeBindingState(bindings),
    trash: normalizeTrashState(trash)
  });
};

export const writeBindingState = async (projectRoot, paths, value, options) => {
  const normalized = normalizeBindingState(value);
  await writeJsonAtomic(projectRoot, paths.bindings, normalized, options);
  return normalized;
};

export const writeTrashState = async (projectRoot, paths, value, options) => {
  const normalized = normalizeTrashState(value);
  await writeJsonAtomic(projectRoot, paths.trash, normalized, options);
  return normalized;
};

export const activeTrashedImageIds = (trashState) => new Set(
  trashState.entries.flatMap((entry) => entry.imageIds)
);

export const projectGalleryReceipts = (receipts, lifecycle) => {
  const bindings = new Map(lifecycle.bindings.bindings.map((item) => [item.externalAssetKey, item]));
  const trashed = activeTrashedImageIds(lifecycle.trash);
  const projected = new Map();
  for (const [imageId, receipt] of receipts) {
    if (trashed.has(imageId)) continue;
    const binding = bindings.get(receipt.assetKey);
    if (!binding) {
      projected.set(imageId, Object.freeze({
        ...receipt,
        storageAssetKey: receipt.assetKey,
        storageAssetId: receipt.assetId,
        storageAssetName: receipt.assetName,
        storageAssetType: receipt.assetType,
        binding: null
      }));
      continue;
    }
    projected.set(imageId, Object.freeze({
      ...receipt,
      storageAssetKey: receipt.assetKey,
      storageAssetId: receipt.assetId,
      storageAssetName: receipt.assetName,
      storageAssetType: receipt.assetType,
      assetKey: binding.targetAssetKey,
      assetId: binding.targetAssetId,
      assetName: binding.targetAssetName,
      assetType: binding.targetAssetType,
      binding: Object.freeze({
        externalAssetKey: binding.externalAssetKey,
        boundAt: binding.boundAt,
        status: 'bound'
      })
    }));
  }
  return projected;
};

export const restoreStorageIdentity = (receipt) => Object.freeze({
  ...receipt,
  assetKey: receipt.storageAssetKey ?? receipt.assetKey,
  assetId: receipt.storageAssetId ?? receipt.assetId,
  assetName: receipt.storageAssetName ?? receipt.assetName,
  assetType: receipt.storageAssetType ?? receipt.assetType,
  binding: null
});
