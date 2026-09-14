import { createHash } from 'node:crypto';
import { basename, extname } from 'node:path';

import {
  formalAssetsDocumentBySheet,
  readCurrentFormalAssetsFile
} from '../../engine/scripts/lib/formal-assets-contract.mjs';
import { EXTERNAL_ASSET_SHEET_ORDER } from '../../engine/scripts/lib/workbook/external-asset-registration.mjs';
import { screenplayStoragePaths } from '../../engine/scripts/lib/project-storage-layout.mjs';
import {
  withRecoveredPipelineTransactionSnapshot
} from '../../engine/scripts/lib/pipeline-runtime/transaction-protocol.mjs';
import { resolveProjectScreenplayRoot } from './project-storage/layout.mjs';
import { readSafeJson } from './gallery/path-safety.mjs';
import {
  isPublishedCurrentFormalAssets,
  projectApprovedAssetIdentities
} from './screenplay-pipeline/approved-formal-boundary.mjs';
import { IdentitySealStore } from './screenplay-pipeline/identity-seal-store.mjs';
import {
  GALLERY_TYPES,
  SHEET_TO_TYPE,
  galleryAssetIdMatchesType
} from './gallery/constants.mjs';
import { fail } from './gallery/errors.mjs';
import { makeAssetKey } from './gallery/receipt-contracts.mjs';

const FORMAL_TYPES = new Set(GALLERY_TYPES.filter((type) => type !== 'external'));
const MAX_PAGE_SIZE = 100;
const MAX_OFFSET = 10_000_000;

const boundedInteger = (value, fallback, maximum, label) => {
  const candidate = value === undefined || value === null ? fallback
    : typeof value === 'string' && /^\d+$/u.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(candidate) || candidate < 0 || candidate > maximum) {
    fail('INVALID_GALLERY_IMPORT_TARGET_QUERY', `${label}无效`);
  }
  return candidate;
};

const normalizeCatalogRecords = (ordered) => {
  const seenIds = new Set();
  const assets = [];
  for (const sheetName of EXTERNAL_ASSET_SHEET_ORDER) {
    const assetType = SHEET_TO_TYPE[sheetName];
    const records = ordered.get(sheetName) ?? [];
    if (!Array.isArray(records)) {
      fail('GALLERY_IMPORT_CATALOG_INVALID', `${sheetName}资产目录不是数组`, { status: 409 });
    }
    for (const [index, record] of records.entries()) {
      const assetId = typeof record?.assetId === 'string' ? record.assetId.trim() : '';
      const assetName = typeof record?.assetName === 'string' ? record.assetName.trim() : '';
      if (!assetId || !assetName || assetId.length > 256 || assetName.length > 1024
        || !galleryAssetIdMatchesType(assetType, assetId) || seenIds.has(assetId)) {
        fail(
          'GALLERY_IMPORT_CATALOG_INVALID',
          `${sheetName}资产目录第 ${index + 1} 项身份无效或重复`,
          { status: 409 }
        );
      }
      seenIds.add(assetId);
      assets.push(Object.freeze({
        assetKey: makeAssetKey(assetType, assetId),
        assetType,
        assetId,
        assetName
      }));
    }
  }
  return Object.freeze(assets);
};

const unavailableCatalog = (status, message) => Object.freeze({
  version: 1,
  status,
  sourceFingerprint: null,
  message,
  assets: Object.freeze([])
});

/** Loads the same single current formal-asset document used by queue construction. */
export const loadGalleryImportCatalog = async ({ projectRoot }) => {
  const screenplayRoot = await resolveProjectScreenplayRoot(projectRoot);
  const storage = screenplayStoragePaths(screenplayRoot);
  try {
    const reading = await readSafeJson(projectRoot, storage.readingProgress, { optional: true });
    const internalScreenplay = reading?.owner === 'screenplay-pipeline';
    const approved = internalScreenplay
      ? await new IdentitySealStore(projectRoot).readCurrent()
      : null;
    if (internalScreenplay && approved === null) {
      return unavailableCatalog('none', '内部剧本的人工审核尚未完成，当前正式资产尚未生成');
    }
    const current = await withRecoveredPipelineTransactionSnapshot(
      screenplayRoot,
      () => readCurrentFormalAssetsFile(storage.formalAssets)
    );
    if (current === null) {
      return unavailableCatalog('none', internalScreenplay
        ? '制作说明尚未完成，当前正式资产尚未生成'
        : '当前项目尚无正式资产');
    }
    if (internalScreenplay && !isPublishedCurrentFormalAssets(
      current.document,
      projectApprovedAssetIdentities(approved)
    )) {
      return unavailableCatalog('none', '制作说明尚未完成，当前正式资产尚未生成');
    }
    return Object.freeze({
      version: 1,
      status: 'available',
      source: 'current-formal-assets',
      sourceFingerprint: current.sha256,
      message: null,
      assets: normalizeCatalogRecords(formalAssetsDocumentBySheet(current.document))
    });
  } catch {
    return unavailableCatalog('invalid', '项目当前正式资产无法读取或无效');
  }
};

export const findGalleryImportTarget = (catalog, { assetType, assetId }) => {
  const type = typeof assetType === 'string' ? assetType.trim() : '';
  const id = typeof assetId === 'string' ? assetId.trim() : '';
  if (catalog.status !== 'available') {
    fail('GALLERY_IMPORT_BINDING_UNAVAILABLE', catalog.message || '当前项目没有可绑定的资产目录', {
      status: 409
    });
  }
  if (!FORMAL_TYPES.has(type) || !id) {
    fail('INVALID_GALLERY_IMPORT_TARGET', '绑定目标资产类型或编号无效');
  }
  const matched = catalog.assets.find((asset) => asset.assetType === type && asset.assetId === id);
  if (!matched) fail('GALLERY_IMPORT_TARGET_NOT_FOUND', '绑定目标已不在当前资产表中', { status: 409 });
  return matched;
};

export const galleryImportTargetGeneration = ({ catalog, galleryAssets }) => createHash('sha256')
  .update(JSON.stringify({
    status: catalog.status,
    sourceFingerprint: catalog.sourceFingerprint,
    assets: [...galleryAssets].map((asset) => ({
      assetType: asset.assetType,
      assetId: asset.assetId,
      currentImageId: asset.currentImageId ?? null
    })).sort((left, right) => (
      left.assetType.localeCompare(right.assetType)
      || left.assetId.localeCompare(right.assetId)
    ))
  }))
  .digest('hex');

export const pageGalleryImportTargets = ({
  projectId,
  catalog,
  query,
  assetType,
  limit,
  offset,
  imageAssetKeys,
  generation,
  expectedGeneration = null
}) => {
  const pageLimit = boundedInteger(limit, 50, MAX_PAGE_SIZE, '绑定目标分页数量');
  if (pageLimit < 1) fail('INVALID_GALLERY_IMPORT_TARGET_QUERY', '绑定目标分页数量无效');
  const pageOffset = boundedInteger(offset, 0, MAX_OFFSET, '绑定目标分页偏移');
  if (!/^[a-f0-9]{64}$/u.test(generation)
    || (expectedGeneration !== null && (typeof expectedGeneration !== 'string'
      || !/^[a-f0-9]{64}$/u.test(expectedGeneration)))) {
    fail('INVALID_GALLERY_IMPORT_TARGET_QUERY', '绑定目标 generation 无效');
  }
  if (pageOffset > 0 && expectedGeneration === null) {
    fail('INVALID_GALLERY_IMPORT_TARGET_QUERY', '绑定目标后续页必须绑定 generation');
  }
  if (expectedGeneration !== null && expectedGeneration !== generation) {
    fail('GALLERY_IMPORT_TARGETS_CHANGED', '当前正式资产目录已变化，请从第一页重载', {
      status: 409
    });
  }
  const search = typeof query === 'string' ? query.trim().toLocaleLowerCase() : '';
  if (search.length > 256 || search.includes('\0')) {
    fail('INVALID_GALLERY_IMPORT_TARGET_QUERY', '绑定目标搜索条件无效');
  }
  const type = assetType === undefined || assetType === null || assetType === ''
    ? null
    : String(assetType);
  if (type !== null && !FORMAL_TYPES.has(type)) {
    fail('INVALID_GALLERY_IMPORT_TARGET_QUERY', '绑定目标类别筛选无效');
  }
  const matched = catalog.assets.filter((asset) => (
    (!type || asset.assetType === type)
    && (!search || `${asset.assetId}\0${asset.assetName}`.toLocaleLowerCase().includes(search))
  ));
  const selected = matched.slice(pageOffset, pageOffset + pageLimit).map((asset) => ({
    ...asset,
    hasGalleryImage: imageAssetKeys.has(asset.assetKey)
  }));
  return Object.freeze({
    version: 2,
    projectId,
    generation,
    sourceFingerprint: catalog.sourceFingerprint,
    catalogStatus: catalog.status,
    catalogSource: catalog.source ?? null,
    message: catalog.message ?? null,
    targets: Object.freeze(selected),
    page: Object.freeze({
      offset: pageOffset,
      limit: pageLimit,
      total: matched.length,
      nextOffset: pageOffset + selected.length < matched.length
        ? pageOffset + selected.length
        : null
    })
  });
};

export const safeGalleryImportFilename = (value) => {
  const name = typeof value === 'string' ? basename(value.normalize('NFC').trim()) : '';
  const extension = extname(name).toLowerCase();
  if (!name || name.length > 255 || !['.png', '.jpg', '.jpeg', '.bmp', '.webp'].includes(extension)
    || /[\u0000-\u001f\u007f]/u.test(name)) {
    fail('INVALID_GALLERY_IMPORT_NAME', '导入图片文件名或格式无效');
  }
  return Object.freeze({ name, extension });
};
