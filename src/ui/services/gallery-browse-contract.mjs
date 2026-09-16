import {
  ASSET_TYPES,
  exactKeys,
  fail,
  IMAGE_ID,
  projectId
} from './gallery-adapter-contracts.mjs';

const STYLE_ID = /^style-[a-f0-9]{32}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const GENERATION = /^[a-f0-9]{64}$/u;
const PROJECT_MODES = new Set(['ordinary', 'season']);
const text = (value, maximum, { empty = false } = {}) => typeof value === 'string'
  && (empty || Boolean(value)) && value.length <= maximum && !value.includes('\0');
const nullableImage = (value) => value === null || typeof value === 'string' && IMAGE_ID.test(value);
const nullableSeason = (value) => value === null || Number.isSafeInteger(value) && value > 0;
const nullableProject = (value) => value === null || (() => {
  try { projectId(value); return true; } catch { return false; }
})();
const nullableImageSource = (value) => value === null || exactKeys(value, [
  'projectId', 'galleryStyleId', 'imageId', 'sha256'
]) && nullableProject(value.projectId) && value.projectId !== null
  && STYLE_ID.test(value.galleryStyleId) && IMAGE_ID.test(value.imageId)
  && SHA256.test(value.sha256);
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const MAINTENANCE_STATES = new Set(['idle', 'pending', 'running', 'ready', 'failed']);
const MAINTENANCE_PHASES = new Set([
  'idle', 'queued', 'recovering', 'calibrating', 'publishing', 'ready', 'failed'
]);

export const validateBrowseMaintenanceStatus = (value) => {
  if (!exactKeys(value, [
    'version', 'projectId', 'state', 'phase', 'processed', 'total',
    'startedAt', 'updatedAt', 'completedAt', 'error'
  ]) || value.version !== 1 || !MAINTENANCE_STATES.has(value.state)
    || !MAINTENANCE_PHASES.has(value.phase)
    || !count(value.processed) || !count(value.total) || value.processed > value.total
    || !(value.startedAt === null || Number.isFinite(Date.parse(value.startedAt)))
    || !Number.isFinite(Date.parse(value.updatedAt))
    || !(value.completedAt === null || Number.isFinite(Date.parse(value.completedAt)))
    || !(value.error === null || exactKeys(value.error, ['code', 'message'])
      && text(value.error.code, 128) && text(value.error.message, 512))) {
    fail('INVALID_RESPONSE', '图库维护状态响应无效');
  }
  return Object.freeze({
    ...value,
    projectId: projectId(value.projectId),
    error: value.error === null ? null : Object.freeze({ ...value.error })
  });
};

const validateSync = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !Number.isFinite(Date.parse(value.updatedAt))) {
    fail('INVALID_RESPONSE', '图库同步状态无效');
  }
  if (value.status === 'ready' && exactKeys(value, ['status', 'updatedAt'])) {
    return Object.freeze({ ...value });
  }
  if (!['syncing', 'failed'].includes(value.status)
    || !exactKeys(value, ['status', 'updatedAt', 'phase', 'processed', 'total', 'error'])
    || !MAINTENANCE_PHASES.has(value.phase)
    || !count(value.processed) || !count(value.total) || value.processed > value.total
    || !(value.error === null || exactKeys(value.error, ['code', 'message'])
      && text(value.error.code, 128) && text(value.error.message, 512))) {
    fail('INVALID_RESPONSE', '图库同步状态无效');
  }
  return Object.freeze({
    ...value,
    error: value.error === null ? null : Object.freeze({ ...value.error })
  });
};

const validateItem = (item) => {
  if (!exactKeys(item, [
    'galleryStyleId', 'entityId', 'entity', 'name', 'assetType', 'assetId',
    'imageAssetId', 'currentImageId', 'coverImageId', 'versionCount',
    'pendingReviewCount', 'entityStyleCount', 'source', 'sortKey', 'searchText'
  ]) || !exactKeys(item.entity, [
    'entityId', 'name', 'defaultStyleId', 'defaultReason'
  ]) || !exactKeys(item.source, [
    'creationProjectId', 'creationSeasonNumber', 'firstFormalProjectId',
    'firstFormalSeasonNumber', 'firstFormalAssetId', 'firstFormalAssetType',
    'currentImageSource'
  ]) || !STYLE_ID.test(item.galleryStyleId)
    || !text(item.entityId, 256) || item.entity.entityId !== item.entityId
    || !text(item.entity.name, 1024)
    || !(item.entity.defaultStyleId === null || STYLE_ID.test(item.entity.defaultStyleId))
    || !text(item.entity.defaultReason, 1024, { empty: true })
    || !text(item.name, 1024) || !ASSET_TYPES.has(item.assetType)
    || !(item.assetId === null || text(item.assetId, 256))
    || !text(item.imageAssetId, 256)
    || !nullableImage(item.currentImageId) || !nullableImage(item.coverImageId)
    || !count(item.versionCount) || !count(item.pendingReviewCount)
    || !(item.entityStyleCount === null
      || Number.isSafeInteger(item.entityStyleCount) && item.entityStyleCount > 0)
    || item.pendingReviewCount > item.versionCount
    || !nullableProject(item.source.creationProjectId)
    || !nullableProject(item.source.firstFormalProjectId)
    || !nullableImageSource(item.source.currentImageSource)
    || !nullableSeason(item.source.creationSeasonNumber)
    || !nullableSeason(item.source.firstFormalSeasonNumber)
    || !(item.source.firstFormalAssetId === null
      || text(item.source.firstFormalAssetId, 256))
    || !(item.source.firstFormalAssetType === null
      || ASSET_TYPES.has(item.source.firstFormalAssetType))
    || ((item.source.firstFormalAssetId === null)
      !== (item.source.firstFormalAssetType === null))
    || ((item.source.firstFormalProjectId === null)
      !== (item.source.firstFormalAssetId === null))
    || (item.source.creationProjectId === null
      && item.source.creationSeasonNumber !== null)
    || !text(item.sortKey, 4096) || !text(item.searchText, 8192, { empty: true })) {
    fail('INVALID_RESPONSE', '图库浏览条目无效');
  }
  return Object.freeze({
    ...item,
    entity: Object.freeze({ ...item.entity }),
    source: Object.freeze({ ...item.source })
  });
};

export const validateBrowsePage = (value) => {
  if (!exactKeys(value, [
    'version', 'projectId', 'projectMode', 'generation', 'sync', 'items', 'page'
  ]) || value.version !== 1 || !PROJECT_MODES.has(value.projectMode)
    || !GENERATION.test(value.generation)
    || !Array.isArray(value.items)
    || !exactKeys(value.page, ['offset', 'limit', 'total', 'nextOffset'])) {
    fail('INVALID_RESPONSE', '图库浏览分页响应无效');
  }
  const id = projectId(value.projectId);
  const sync = validateSync(value.sync);
  const items = value.items.map(validateItem);
  const { offset, limit, total, nextOffset } = value.page;
  if (!count(offset) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100
    || !count(total) || offset > total || items.length > limit
    || !(nextOffset === null || Number.isSafeInteger(nextOffset)
      && nextOffset > offset && nextOffset <= total)
    || (nextOffset === null && offset + items.length < total)
    || new Set(items.map((item) => item.galleryStyleId)).size !== items.length) {
    fail('INVALID_RESPONSE', '图库浏览分页边界无效');
  }
  return Object.freeze({
    version: 1,
    projectId: id,
    projectMode: value.projectMode,
    generation: value.generation,
    sync,
    items: Object.freeze(items),
    page: Object.freeze({ offset, limit, total, nextOffset })
  });
};

export const validateBrowseRebuild = (value) => {
  if (!exactKeys(value, ['version', 'projectId', 'generation', 'itemCount'])
    || value.version !== 1 || !GENERATION.test(value.generation) || !count(value.itemCount)) {
    fail('INVALID_RESPONSE', '图库浏览投影重建响应无效');
  }
  return Object.freeze({
    version: 1,
    projectId: projectId(value.projectId),
    generation: value.generation,
    itemCount: value.itemCount
  });
};
