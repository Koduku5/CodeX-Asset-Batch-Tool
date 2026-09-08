import { ASSET_TYPES, IMAGE_ID, IMAGE_GROUP_ID, fail, projectId } from './gallery-adapter-contracts.mjs';

export const validateRevisionHistory = (value) => {
  if (!value || value.version !== 1 || !Array.isArray(value.items)
    || !Number.isSafeInteger(value.total) || value.total < 0
    || (value.nextOffset !== null && (!Number.isSafeInteger(value.nextOffset) || value.nextOffset < 0))) {
    fail('INVALID_RESPONSE', '返修历史响应无效');
  }
  projectId(value.projectId);
  for (const item of value.items) {
    if (!IMAGE_ID.test(item.imageId) || !IMAGE_GROUP_ID.test(item.groupId)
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
  return value;
};
