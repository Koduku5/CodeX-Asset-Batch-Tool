import { lstat, readFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';

import {
  EXTERNAL_ASSET_SHEET_ORDER,
  validateExternalAssetRegistration
} from '../../engine/scripts/lib/workbook/external-asset-registration.mjs';
import { readOrderedAssetRecords } from '../../engine/scripts/lib/image_queue_asset_source.mjs';
import { screenplayStoragePaths } from '../../engine/scripts/lib/project-storage-layout.mjs';
import { resolveProjectScreenplayRoot } from './project-storage/layout.mjs';
import {
  GALLERY_TYPES,
  SHEET_TO_TYPE,
  galleryAssetIdMatchesType
} from './gallery/constants.mjs';
import { fail } from './gallery/errors.mjs';
import { assertSafePath } from './gallery/path-safety.mjs';
import { makeAssetKey } from './gallery/receipt-contracts.mjs';

const FORMAL_TYPES = new Set(GALLERY_TYPES.filter((type) => type !== 'external'));
const RECORD_FILES = Object.freeze({
  角色: '角色记录.json',
  生物: '生物记录.json',
  群演: '群演记录.json',
  场景: '场景记录.json',
  道具: '道具记录.json'
});
const MAX_CATALOG_BYTES = 128 * 1024 * 1024;
const MAX_PAGE_SIZE = 100;
const MAX_OFFSET = 10_000_000;

const optionalFileInfo = async (target) => {
  try {
    return await lstat(target);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
};

const readCatalogJson = async (projectRoot, target) => {
  const info = await optionalFileInfo(target);
  if (!info) return null;
  await assertSafePath(projectRoot, target, { type: 'file' });
  if (!info.isFile() || info.isSymbolicLink() || info.size < 2 || info.size > MAX_CATALOG_BYTES) {
    fail('GALLERY_IMPORT_CATALOG_INVALID', '项目资产目录文件不安全或超过读取上限', { status: 409 });
  }
  let value;
  try {
    value = JSON.parse(await readFile(target, 'utf8'));
  } catch {
    fail('GALLERY_IMPORT_CATALOG_INVALID', '项目资产目录 JSON 已损坏', { status: 409 });
  }
  return value;
};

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
  message,
  assets: Object.freeze([])
});

/**
 * Loads the same authoritative asset source used by queue construction.  An
 * external registration wins over cumulative records and the two identities
 * are never merged.
 */
export const loadGalleryImportCatalog = async ({ projectRoot }) => {
  const screenplayRoot = await resolveProjectScreenplayRoot(projectRoot);
  const storage = screenplayStoragePaths(screenplayRoot);
  const registration = await readCatalogJson(projectRoot, storage.externalAssetRegistration);
  if (registration !== null) {
    if (!validateExternalAssetRegistration(registration, {
      sheetOrder: EXTERNAL_ASSET_SHEET_ORDER
    })) {
      return unavailableCatalog('invalid', '外部资产登记存在，但结构无效，请重新注册资产表');
    }
    const ordered = new Map(EXTERNAL_ASSET_SHEET_ORDER.map((sheetName) => [
      sheetName,
      registration.assets[sheetName]
    ]));
    return Object.freeze({
      version: 1,
      status: 'available',
      source: 'external-registration',
      message: null,
      assets: normalizeCatalogRecords(ordered)
    });
  }

  const recordPaths = EXTERNAL_ASSET_SHEET_ORDER.map((sheetName) => (
    join(storage.cumulativeRecords, RECORD_FILES[sheetName])
  ));
  const existing = await Promise.all(recordPaths.map(optionalFileInfo));
  if (existing.every((info) => info === null)) {
    return unavailableCatalog('none', '当前项目尚无资产表');
  }
  if (existing.some((info) => info === null)) {
    return unavailableCatalog('invalid', '项目正式资产目录不完整，请先修复资产数据');
  }
  try {
    const ordered = await readOrderedAssetRecords(screenplayRoot, EXTERNAL_ASSET_SHEET_ORDER);
    return Object.freeze({
      version: 1,
      status: 'available',
      source: 'cumulative-records',
      message: null,
      assets: normalizeCatalogRecords(ordered)
    });
  } catch (error) {
    return unavailableCatalog('invalid', error?.message || '项目正式资产目录无效');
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

export const pageGalleryImportTargets = ({ catalog, query, assetType, limit, offset, imageAssetKeys }) => {
  const pageLimit = boundedInteger(limit, 50, MAX_PAGE_SIZE, '绑定目标分页数量');
  if (pageLimit < 1) fail('INVALID_GALLERY_IMPORT_TARGET_QUERY', '绑定目标分页数量无效');
  const pageOffset = boundedInteger(offset, 0, MAX_OFFSET, '绑定目标分页偏移');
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
    version: 1,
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
