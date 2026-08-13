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
const GENERATION_PATTERN = /^[a-f0-9]{64}$/u;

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

const reviewStatus = (receipt, index) => {
  if (index.currentByAsset[receipt.assetKey] === receipt.imageId) return 'current';
  if (receipt.storedStatus === 'pending' && !index.approvedImageIds.includes(receipt.imageId)) {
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
  createdAt: receipt.createdAt,
  backend: receipt.backend,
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

const versionGeneration = (versions, currentImageId) => {
  const hash = createHash('sha256').update(currentImageId ?? '').update('\0');
  for (const receipt of versions) hash.update(receipt.imageId).update('\0');
  return hash.digest('hex');
};

const assetCollectionGeneration = (entries) => {
  const hash = createHash('sha256');
  for (const entry of entries) {
    hash.update(entry.current.assetKey).update('\0');
    hash.update(versionGeneration(entry.versions, entry.currentImageId)).update('\0');
  }
  return hash.digest('hex');
};

const orderedAssets = ({ index, types, query }) => {
  const grouped = new Map();
  for (const receipt of index.receipts) {
    if (!grouped.has(receipt.assetKey)) grouped.set(receipt.assetKey, []);
    grouped.get(receipt.assetKey).push(receipt);
  }
  const assets = [];
  for (const versions of grouped.values()) {
    const currentImageId = index.currentByAsset[versions[0].assetKey];
    const current = versions.find((item) => item.imageId === currentImageId) ?? versions[0];
    if (types && !types.has(current.assetType)) continue;
    if (query && !`${current.assetId}\0${current.assetName}`.toLocaleLowerCase().includes(query)) continue;
    assets.push({ current, currentImageId, versions: [...versions].sort((left, right) => (
      Date.parse(right.createdAt) - Date.parse(left.createdAt)
      || right.imageId.localeCompare(left.imageId)
    )) });
  }
  const typeOrder = new Map(GALLERY_TYPES.map((type, indexValue) => [type, indexValue]));
  assets.sort((left, right) => (
    typeOrder.get(left.current.assetType) - typeOrder.get(right.current.assetType)
    || left.current.assetId.localeCompare(right.current.assetId)
    || left.current.assetName.localeCompare(right.current.assetName)
  ));
  return assets;
};

const assetSummaryDto = (entry, index, preview = null) => {
  const derivationMemberReceipts = [];
  const seenPresetIds = new Set();
  for (const item of entry.versions) {
    const presetId = item.derivation?.presetId;
    if (!presetId || seenPresetIds.has(presetId)) continue;
    seenPresetIds.add(presetId);
    derivationMemberReceipts.push(item);
  }
  const inlineVersions = [
    entry.versions.find((item) => item.imageId === entry.currentImageId),
    ...derivationMemberReceipts,
    ...entry.versions.filter((item) => item.imageId !== entry.currentImageId)
  ].filter((item, itemIndex, items) => (
    item && items.findIndex((candidate) => candidate?.imageId === item.imageId) === itemIndex
  )).slice(0, INLINE_GALLERY_VERSION_LIMIT);
  return {
    assetId: entry.current.assetId,
    assetName: entry.current.assetName,
    assetType: entry.current.assetType,
    currentImageId: entry.currentImageId,
    pendingReviewCount: entry.versions.filter((item) => reviewStatus(item, index) === 'pending').length,
    versionCount: entry.versions.length,
    versionGeneration: versionGeneration(entry.versions, entry.currentImageId),
    derivationMembers: derivationMemberReceipts.map((item) => versionDto(item, index)),
    versions: inlineVersions.map((item) => versionDto(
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
  const matched = index.receipts.filter((receipt) => receipt.assetId === assetId);
  if (!matched.length) fail('GALLERY_ASSET_NOT_FOUND', '图库资产不存在', { status: 404 });
  if (new Set(matched.map((receipt) => receipt.assetKey)).size !== 1) {
    fail('GALLERY_ASSET_CONFLICT', '图库资产编号存在冲突', { status: 409 });
  }
  const ordered = [...matched].sort((left, right) => (
    Date.parse(right.createdAt) - Date.parse(left.createdAt)
    || right.imageId.localeCompare(left.imageId)
  ));
  const currentImageId = index.currentByAsset[matched[0].assetKey] ?? ordered[0].imageId;
  const currentVersion = ordered.find((receipt) => receipt.imageId === currentImageId) ?? ordered[0];
  const generation = versionGeneration(ordered, currentImageId);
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
    asset: assetSummaryDto({ current: currentVersion, currentImageId, versions: ordered }, index),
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
