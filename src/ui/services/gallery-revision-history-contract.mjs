import {
  ASSET_TYPES, IMAGE_ID, IMAGE_GROUP_ID, exactKeys, fail, projectId
} from './gallery-adapter-contracts.mjs';

export const validateRevisionHistory = (value) => {
  if (!exactKeys(value, ['version', 'projectId', 'generation', 'items', 'page'])
    || value.version !== 2 || !/^[a-f0-9]{64}$/u.test(value.generation)
    || !Array.isArray(value.items)
    || !exactKeys(value.page, ['offset', 'limit', 'total', 'nextOffset'])) {
    fail('INVALID_RESPONSE', '返修历史响应无效');
  }
  const id = projectId(value.projectId);
  const { offset, limit, total, nextOffset } = value.page;
  if (![offset, total].every((item) => Number.isSafeInteger(item) && item >= 0)
    || !Number.isSafeInteger(limit) || limit < 1 || limit > 100
    || offset > total || value.items.length > limit
    || !(nextOffset === null || Number.isSafeInteger(nextOffset)
      && nextOffset > offset && nextOffset <= total)
    || (nextOffset === null
      ? offset + value.items.length !== total
      : nextOffset !== offset + value.items.length)) {
    fail('INVALID_RESPONSE', '返修历史分页边界无效');
  }
  for (const item of value.items) {
    if (!exactKeys(item, [
      'imageId', 'assetId', 'assetName', 'assetType', 'groupId', 'currentImageId',
      'purpose', 'purposeTitle', 'revisionNumber', 'createdAt', 'parentImageId',
      'parentDeleted', 'integrityStatus', 'lineageStatus'
    ]) || !IMAGE_ID.test(item.imageId) || !IMAGE_GROUP_ID.test(item.groupId)
      || !ASSET_TYPES.has(item.assetType) || typeof item.assetId !== 'string' || typeof item.assetName !== 'string'
      || typeof item.purpose !== 'string' || (item.purposeTitle !== null && typeof item.purposeTitle !== 'string')
      || !Number.isSafeInteger(item.revisionNumber) || item.revisionNumber < 0
      || !Number.isFinite(Date.parse(item.createdAt)) || typeof item.parentDeleted !== 'boolean'
      || (item.parentImageId !== null && !IMAGE_ID.test(item.parentImageId))
      || (item.currentImageId !== null && !IMAGE_ID.test(item.currentImageId))
      || !['available', 'missing', 'corrupt'].includes(item.integrityStatus)
      || !['root', 'ok', 'missing_parent', 'parent_asset_mismatch', 'parent_group_mismatch', 'cycle', 'ancestor_invalid'].includes(item.lineageStatus)) {
      fail('INVALID_RESPONSE', '返修历史版本无效');
    }
  }
  if (new Set(value.items.map((item) => item.imageId)).size !== value.items.length) {
    fail('INVALID_RESPONSE', '返修历史版本重复');
  }
  return Object.freeze({
    version: 2,
    projectId: id,
    generation: value.generation,
    items: Object.freeze(value.items.map((item) => Object.freeze({ ...item }))),
    page: Object.freeze({ offset, limit, total, nextOffset })
  });
};
