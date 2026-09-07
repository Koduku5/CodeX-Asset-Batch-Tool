import { createHash } from 'node:crypto';

import {
  GALLERY_TYPES,
  PROMPT_PREVIEW_LENGTH
} from './constants.mjs';
import { fail } from './errors.mjs';

export const DEFAULT_GALLERY_PAGE_SIZE = 48;
export const MAX_GALLERY_PAGE_SIZE = 100;
export const MAX_GALLERY_OFFSET = 10_000_000;
export const INLINE_GALLERY_VERSION_LIMIT = 8;

const TYPE_SET = new Set(GALLERY_TYPES);
const TYPE_ORDER = new Map(GALLERY_TYPES.map((type, index) => [type, index]));
const GENERATION_PATTERN = /^[a-f0-9]{64}$/u;
const indexProjectionCache = new WeakMap();

const assertExpectedGeneration = (value, label) => {
  if (value !== null && (typeof value !== 'string' || !GENERATION_PATTERN.test(value))) {
    fail('INVALID_GALLERY_PAGE', `${label} generation 无效`);
  }
};

export const normalizeGalleryTypes = (types) => {
  if (types === undefined || types === null) return null;
  if (!Array.isArray(types)
    || new Set(types).size !== types.length
    || types.some((type) => !TYPE_SET.has(type))) {
    fail('INVALID_GALLERY_FILTER', '图库资产类型筛选无效');
  }
  return new Set(types);
};

export const normalizeGalleryQuery = (query) => {
  if (query === undefined || query === null) return '';
  if (typeof query !== 'string' || query.length > 256 || query.includes('\0')) {
    fail('INVALID_GALLERY_QUERY', '图库搜索条件无效');
  }
  return query.trim().toLocaleLowerCase();
};

const boundedInteger = (value, label, { minimum, maximum }) => {
  const number = typeof value === 'string' && /^\d+$/u.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum) {
    fail('INVALID_GALLERY_PAGE', `${label}无效`);
  }
  return number;
};

export const normalizeGalleryPage = ({ limit, offset } = {}) => {
  if (limit === undefined && offset === undefined) return null;
  return Object.freeze({
    limit: boundedInteger(limit ?? DEFAULT_GALLERY_PAGE_SIZE, '图库分页数量', {
      minimum: 1,
      maximum: MAX_GALLERY_PAGE_SIZE
    }),
    offset: boundedInteger(offset ?? 0, '图库分页偏移', {
      minimum: 0,
      maximum: MAX_GALLERY_OFFSET
    })
  });
};

const compareVersions = (left, right) => (
  Date.parse(right.createdAt) - Date.parse(left.createdAt)
  || right.imageId.localeCompare(left.imageId)
);

const versionGeneration = (versions, currentImageId, currentByGroup = {}) => {
  const hash = createHash('sha256').update(currentImageId ?? '').update('\0');
  for (const receipt of versions) hash.update(receipt.imageId).update('\0').update(currentByGroup[receipt.groupId] ?? '').update('\0');
  return hash.digest('hex');
};

const inlineVersionProjection = (versions, currentImageId) => {
  const derivationMemberReceipts = [];
  const seenPresetIds = new Set();
  for (const item of versions) {
    const presetId = item.derivation?.presetId;
    if (!presetId || seenPresetIds.has(presetId)) continue;
    seenPresetIds.add(presetId);
    derivationMemberReceipts.push(item);
  }
  const inlineVersions = [];
  const inlineImageIds = new Set();
  const appendInline = (item) => {
    if (!item || inlineVersions.length >= INLINE_GALLERY_VERSION_LIMIT || inlineImageIds.has(item.imageId)) return;
    inlineImageIds.add(item.imageId);
    inlineVersions.push(item);
  };
  appendInline(versions.find((item) => item.imageId === currentImageId));
  for (const item of derivationMemberReceipts) appendInline(item);
  for (const item of versions) appendInline(item);
  return {
    derivationMemberReceipts: Object.freeze(derivationMemberReceipts),
    inlineVersions: Object.freeze(inlineVersions)
  };
};

const indexProjection = (index) => {
  const cached = indexProjectionCache.get(index);
  if (cached) return cached;
  const approvedImageIds = new Set(index.approvedImageIds);
  const groupedByAssetKey = new Map();
  for (const receipt of index.receipts) {
    if (!groupedByAssetKey.has(receipt.assetKey)) groupedByAssetKey.set(receipt.assetKey, []);
    groupedByAssetKey.get(receipt.assetKey).push(receipt);
  }
  const assets = [];
  const assetsByAssetId = new Map();
  for (const versions of groupedByAssetKey.values()) {
    versions.sort(compareVersions);
    const requestedCurrentImageId = index.currentByAsset[versions[0].assetKey];
    const current = versions.find((item) => item.imageId === requestedCurrentImageId) ?? versions.find((item) => index.currentByGroup?.[item.groupId] === item.imageId) ?? versions[0];
    const currentImageId = current.imageId;
    const immutableVersions = Object.freeze(versions);
    const entry = Object.freeze({
      current,
      currentImageId,
      versions: immutableVersions,
      pendingReviewCount: versions.reduce((count, item) => count + Number(
        item.imageId !== (index.currentByGroup?.[item.groupId] ?? currentImageId)
        && item.storedStatus === 'pending'
        && !approvedImageIds.has(item.imageId)
      ), 0),
      versionGeneration: versionGeneration(versions, currentImageId, index.currentByGroup),
      searchText: `${current.assetId}\0${current.assetName}`.toLocaleLowerCase(),
      ...inlineVersionProjection(versions, currentImageId)
    });
    assets.push(entry);
    const assetIdEntries = assetsByAssetId.get(current.assetId) ?? [];
    assetIdEntries.push(entry);
    assetsByAssetId.set(current.assetId, assetIdEntries);
  }
  assets.sort((left, right) => (
    TYPE_ORDER.get(left.current.assetType) - TYPE_ORDER.get(right.current.assetType)
    || left.current.assetId.localeCompare(right.current.assetId)
    || left.current.assetName.localeCompare(right.current.assetName)
  ));
  for (const [assetId, entries] of assetsByAssetId) {
    assetsByAssetId.set(assetId, Object.freeze(entries));
  }
  const projection = Object.freeze({
    approvedImageIds,
    assets: Object.freeze(assets),
    assetsByAssetId
  });
  indexProjectionCache.set(index, projection);
  return projection;
};

const reviewStatus = (receipt, index) => {
  // The asset summary keeps one cover; product selections are exposed by the versioned group API.
  const cover = indexProjection(index).assetsByAssetId.get(receipt.assetId)?.find((entry) => entry.current.assetKey === receipt.assetKey)?.currentImageId;
  if (cover === receipt.imageId) return 'current';
  if (index.currentByGroup?.[receipt.groupId] === receipt.imageId) return 'history';
  if (receipt.storedStatus === 'pending' && !indexProjection(index).approvedImageIds.has(receipt.imageId)) {
    return 'pending';
  }
  return 'history';
};

const promptPreview = (prompt) => {
  if (!prompt) return null;
  return [...prompt].slice(0, PROMPT_PREVIEW_LENGTH).join('');
};

const versionDto = (receipt, index, preview = null) => ({
  imageId: receipt.imageId,
  parentImageId: receipt.parentImageId,
  ...(receipt.sourceReference ? { sourceImageId: receipt.sourceReference.imageId } : {}),
  createdAt: receipt.createdAt,
  backend: receipt.backend,
  originKind: receipt.originKind,
  sourceName: receipt.sourceName ?? null,
  importId: receipt.importId ?? null,
  storageAssetId: receipt.storageAssetId ?? receipt.assetId,
  storageAssetType: receipt.storageAssetType ?? receipt.assetType,
  ...(receipt.binding ? { binding: receipt.binding } : {}),
  promptSource: receipt.promptSource,
  promptAvailable: receipt.promptAvailable,
  ...(preview ? { promptPreview: preview } : {}),
  revisionInstruction: null,
  reviewStatus: reviewStatus(receipt, index),
  width: receipt.source.width ?? null,
  height: receipt.source.height ?? null,
  integrityStatus: receipt.integrityStatus,
  lineageStatus: receipt.lineageStatus,
  ...(receipt.outputPurpose !== 'primary' ? { outputPurpose: receipt.outputPurpose } : {}),
  ...(receipt.derivation ? {
    derivationPresetId: receipt.derivation.presetId,
    derivationPresetVersion: receipt.derivation.presetVersion,
    derivationTitle: receipt.derivation.presetTitle
  } : {})
});

const assetCollectionGeneration = (entries) => {
  const hash = createHash('sha256');
  for (const entry of entries) {
    hash.update(entry.current.assetKey).update('\0');
    hash.update(entry.versionGeneration).update('\0');
  }
  return hash.digest('hex');
};

const orderedAssets = ({ index, types, query }) => {
  const assets = [];
  for (const entry of indexProjection(index).assets) {
    const { current } = entry;
    if (types && !types.has(current.assetType)) continue;
    if (query && !entry.searchText.includes(query)) continue;
    assets.push(entry);
  }
  return assets;
};

const assetSummaryDto = (entry, index, preview = null) => {
  return {
    assetId: entry.current.assetId,
    assetName: entry.current.assetName,
    assetType: entry.current.assetType,
    storageAssetId: entry.current.storageAssetId ?? entry.current.assetId,
    storageAssetType: entry.current.storageAssetType ?? entry.current.assetType,
    ...(entry.current.binding ? { binding: entry.current.binding } : {}),
    currentImageId: entry.currentImageId,
    pendingReviewCount: entry.pendingReviewCount,
    versionCount: entry.versions.length,
    versionGeneration: entry.versionGeneration,
    derivationMembers: entry.derivationMemberReceipts.map((item) => versionDto(item, index)),
    versions: entry.inlineVersions.map((item) => versionDto(
      item,
      index,
      item.imageId === entry.currentImageId ? preview : null
    ))
  };
};

const assetDto = async (entry, index, loadReceipt) => {
  let preview = null;
  if (entry.current.promptAvailable) {
    const fullReceipt = await loadReceipt(entry.current);
    preview = promptPreview(fullReceipt.prompt);
  }
  return assetSummaryDto(entry, index, preview);
};

export const buildGalleryVersionPage = ({
  projectId, index, assetId, page, expectedGeneration = null
}) => {
  assertExpectedGeneration(expectedGeneration, '图库版本分页');
  if (typeof assetId !== 'string' || !assetId.trim() || assetId.length > 128
    || assetId.includes('\0') || assetId.includes('/')) {
    fail('INVALID_GALLERY_ASSET_ID', '图库资产编号无效');
  }
  const matched = indexProjection(index).assetsByAssetId.get(assetId) ?? [];
  if (!matched.length) fail('GALLERY_ASSET_NOT_FOUND', '图库资产不存在', { status: 404 });
  if (matched.length !== 1) {
    fail('GALLERY_ASSET_CONFLICT', '图库资产编号存在冲突', { status: 409 });
  }
  const entry = matched[0];
  const ordered = entry.versions;
  const generation = entry.versionGeneration;
  if (page.offset > 0 && typeof expectedGeneration !== 'string') {
    fail('INVALID_GALLERY_PAGE', '后续版本分页必须绑定 generation');
  }
  if (expectedGeneration !== null && expectedGeneration !== generation) {
    fail('GALLERY_VERSION_PAGE_CHANGED', '图库版本集已变化，请从第一页重载', { status: 409 });
  }
  if (page.offset > ordered.length) {
    fail('INVALID_GALLERY_PAGE', '图库版本分页偏移超出结果边界');
  }
  const versions = ordered
    .slice(page.offset, page.offset + page.limit)
    .map((receipt) => versionDto(receipt, index));
  const consumed = page.offset + versions.length;
  return {
    version: 2,
    projectId,
    assetId,
    generation,
    asset: assetSummaryDto(entry, index),
    versions,
    page: {
      offset: page.offset,
      limit: page.limit,
      total: ordered.length,
      nextOffset: consumed < ordered.length ? consumed : null
    }
  };
};

export const buildGalleryList = async ({
  projectId,
  index,
  types = null,
  query = '',
  page = null,
  expectedGeneration = null,
  loadReceipt
}) => {
  assertExpectedGeneration(expectedGeneration, '图库资产分页');
  const ordered = orderedAssets({ index, types, query });
  const generation = assetCollectionGeneration(ordered);
  if (page?.offset > 0 && typeof expectedGeneration !== 'string') {
    fail('INVALID_GALLERY_PAGE', '后续资产分页必须绑定 generation');
  }
  if (expectedGeneration !== null && expectedGeneration !== generation) {
    fail('GALLERY_PAGE_CHANGED', '图库资产集已变化，请从第一页重载', { status: 409 });
  }
  if (page && page.offset > ordered.length) {
    fail('INVALID_GALLERY_PAGE', '图库分页偏移超出结果边界');
  }
  const selected = page ? ordered.slice(page.offset, page.offset + page.limit) : ordered;
  const assets = await Promise.all(selected.map((entry) => assetDto(entry, index, loadReceipt)));
  if (!page) return { version: 1, projectId, assets };
  const consumed = page.offset + assets.length;
  return {
    version: 2,
    projectId,
    generation,
    assets,
    page: {
      offset: page.offset,
      limit: page.limit,
      total: ordered.length,
      nextOffset: consumed < ordered.length ? consumed : null
    }
  };
};
