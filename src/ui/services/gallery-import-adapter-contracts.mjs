import {
  ASSET_TYPES, IMAGE_GROUP_ID, IMAGE_ID, exactKeys, fail, projectId
} from './gallery-adapter-contracts.mjs';

export const IMPORT_ID = /^[a-f0-9]{32}$/u;
export const EXTERNAL_ASSET_ID = /^external-[a-f0-9]{32}$/u;
export const DELETION_ID = /^gallery-delete-[a-f0-9]{32}$/u;
export const FORMAL_ASSET_TYPES = new Set([...ASSET_TYPES].filter((type) => type !== 'external'));
const ORIGIN_KINDS = new Set([
  'generation', 'revision', 'prompt_redraw', 'derivation',
  'historical_import', 'external_import', 'other'
]);

const validDate = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value));

export const validateImportTargets = (value) => {
  if (!exactKeys(value, [
    'version', 'projectId', 'generation', 'sourceFingerprint', 'catalogStatus',
    'catalogSource', 'message', 'targets', 'page', 'importPolicy'
  ]) || value.version !== 2 || !/^[a-f0-9]{64}$/u.test(value.generation)
    || !(value.sourceFingerprint === null || /^[a-f0-9]{64}$/u.test(value.sourceFingerprint))
    || !['none', 'available', 'invalid'].includes(value.catalogStatus)
    || !Array.isArray(value.targets)
    || !exactKeys(value.page, ['offset', 'limit', 'total', 'nextOffset'])
    || !exactKeys(value.importPolicy, ['galleryEmpty', 'allowExternal', 'allowBound', 'defaultMode'])) {
    fail('INVALID_RESPONSE', '图库导入目标响应无效');
  }
  const targets = value.targets.map((target) => {
    if (!exactKeys(target, ['assetKey', 'assetType', 'assetId', 'assetName', 'hasGalleryImage'])
      || !FORMAL_ASSET_TYPES.has(target.assetType)
      || target.assetKey !== `${target.assetType}:${target.assetId}`
      || typeof target.assetName !== 'string' || !target.assetName.trim()
      || typeof target.hasGalleryImage !== 'boolean') {
      fail('INVALID_RESPONSE', '图库导入目标条目无效');
    }
    return Object.freeze({ ...target });
  });
  if (![value.page.offset, value.page.limit, value.page.total]
    .every((item) => Number.isSafeInteger(item) && item >= 0)
    || value.page.limit < 1 || value.page.limit > 100
    || (value.page.nextOffset !== null
      && (!Number.isSafeInteger(value.page.nextOffset) || value.page.nextOffset <= value.page.offset))
    || (value.page.nextOffset === null
      ? value.page.offset + targets.length !== value.page.total
      : value.page.nextOffset !== value.page.offset + targets.length)) {
    fail('INVALID_RESPONSE', '图库导入目标分页无效');
  }
  if ((value.catalogSource !== null
    && value.catalogSource !== 'current-formal-assets')
    || (value.message !== null && typeof value.message !== 'string')
    || !['galleryEmpty', 'allowExternal', 'allowBound'].every(
      (key) => typeof value.importPolicy[key] === 'boolean'
    )
    || !['external', 'bound'].includes(value.importPolicy.defaultMode)
    || (value.catalogStatus === 'available') !== (value.sourceFingerprint !== null)) {
    fail('INVALID_RESPONSE', '图库导入策略无效');
  }
  return Object.freeze({
    ...value,
    projectId: projectId(value.projectId),
    targets: Object.freeze(targets),
    page: Object.freeze({ ...value.page }),
    importPolicy: Object.freeze({ ...value.importPolicy })
  });
};

export const validateMutation = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1) {
    fail('INVALID_RESPONSE', '图库变更回执无效');
  }
  return Object.freeze({ ...value });
};

export const validateTrashState = (value) => {
  if (!exactKeys(value, ['version', 'projectId', 'entries'])
    || value.version !== 1 || !Array.isArray(value.entries)) {
    fail('INVALID_RESPONSE', '图库回收站响应无效');
  }
  const entries = value.entries.map((entry) => {
    if (!exactKeys(entry, [
      'deletionId', 'scope', 'imageIds', 'previewImageId', 'assetId', 'assetName', 'assetType',
      'originKinds', 'versionCount', 'descendantCount', 'deletedAt', 'purgeAt', 'canRestore',
      'versions'
    ]) || !DELETION_ID.test(entry.deletionId) || !['single', 'branch', 'asset'].includes(entry.scope)
      || !Array.isArray(entry.imageIds) || !entry.imageIds.length
      || entry.imageIds.some((imageId) => !IMAGE_ID.test(imageId))
      || !(entry.previewImageId === null || IMAGE_ID.test(entry.previewImageId))
      || !ASSET_TYPES.has(entry.assetType)
      || !Array.isArray(entry.originKinds) || entry.originKinds.some((kind) => !ORIGIN_KINDS.has(kind))
      || !Number.isSafeInteger(entry.versionCount) || entry.versionCount < 0
      || !Number.isSafeInteger(entry.descendantCount) || entry.descendantCount < 0
      || !validDate(entry.deletedAt) || !validDate(entry.purgeAt)
      || typeof entry.canRestore !== 'boolean' || !Array.isArray(entry.versions)
      || entry.versions.length !== entry.imageIds.length) {
      fail('INVALID_RESPONSE', '图库回收站项目无效');
    }
    const versions = entry.versions.map((version) => {
      if (!exactKeys(version, [
        'imageId', 'versionId', 'assetKey', 'groupId', 'purpose', 'parentImageId',
        'sourceImageId', 'wasCurrent'
      ]) || !IMAGE_ID.test(version.imageId) || version.versionId !== version.imageId
        || typeof version.assetKey !== 'string' || !version.assetKey
        || !IMAGE_GROUP_ID.test(version.groupId)
        || typeof version.purpose !== 'string' || !version.purpose
        || !(version.parentImageId === null || IMAGE_ID.test(version.parentImageId))
        || version.sourceImageId !== version.parentImageId
        || typeof version.wasCurrent !== 'boolean') {
        fail('INVALID_RESPONSE', '图库回收站版本身份无效');
      }
      return Object.freeze({ ...version });
    });
    return Object.freeze({
      ...entry,
      imageIds: Object.freeze([...entry.imageIds]),
      versions: Object.freeze(versions)
    });
  });
  return Object.freeze({
    version: 1,
    projectId: projectId(value.projectId),
    entries: Object.freeze(entries)
  });
};
