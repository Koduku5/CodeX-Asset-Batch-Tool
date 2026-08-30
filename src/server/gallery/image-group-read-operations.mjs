import { fail } from './errors.mjs';
import { IMAGE_GROUP_ID_PATTERN } from './image-group-contracts.mjs';

const assertAssetId = (value) => {
  if (typeof value !== 'string' || !value.trim() || value.length > 128
    || value.includes('\0') || value.includes('/')) {
    fail('INVALID_GALLERY_ASSET_ID', '图库资产编号无效');
  }
  return value;
};

const versionDto = (receipt, index, groupId) => ({
  imageId: receipt.imageId,
  groupId,
  assetId: receipt.assetId,
  parentImageId: receipt.parentImageId,
  createdAt: receipt.createdAt,
  reviewStatus: index.currentByGroup[groupId] === receipt.imageId
    ? 'current'
    : receipt.storedStatus === 'pending' && !index.approvedImageIds.includes(receipt.imageId)
      ? 'pending'
      : 'history'
});

const primaryGroupForAsset = (index, assetId) => {
  const matched = new Map();
  for (const receipt of index.receipts) {
    if (receipt.assetId !== assetId || receipt.outputPurpose !== 'primary') continue;
    const versions = matched.get(receipt.assetKey) ?? [];
    versions.push(receipt);
    matched.set(receipt.assetKey, versions);
  }
  if (!matched.size) fail('GALLERY_ASSET_NOT_FOUND', '图库资产不存在', { status: 404 });
  if (matched.size !== 1) fail('GALLERY_ASSET_CONFLICT', '图库资产编号存在冲突', { status: 409 });
  const [[assetKey, versions]] = matched;
  const groupId = index.primaryGroupByAsset[assetKey];
  const currentVersionId = index.currentByGroup[groupId];
  const current = versions.find((item) => item.imageId === currentVersionId);
  if (!groupId || !current) {
    fail('GALLERY_GROUP_STATE_INVALID', '主图组当前版本状态无效', { status: 409 });
  }
  return { groupId, current, versions };
};

const primaryGroupById = (index, groupId) => {
  if (typeof groupId !== 'string' || !IMAGE_GROUP_ID_PATTERN.test(groupId)) {
    fail('INVALID_GALLERY_GROUP_ID', '图片组编号无效');
  }
  const versions = index.receipts.filter((receipt) => (
    receipt.groupId === groupId && receipt.outputPurpose === 'primary'
  ));
  const currentVersionId = index.currentByGroup[groupId];
  const current = versions.find((item) => item.imageId === currentVersionId);
  if (!versions.length || !current) {
    fail('GALLERY_IMAGE_GROUP_NOT_FOUND', '图片组不存在', { status: 404 });
  }
  return { groupId, current, versions };
};

export const createImageGroupReadOperations = ({ withCachedIndex }) => {
  const listImageGroups = async ({ projectId, assetId } = {}) => {
    const requestedAssetId = assertAssetId(assetId);
    return withCachedIndex(projectId, ({ id, index }) => {
      const { groupId, current, versions } = primaryGroupForAsset(index, requestedAssetId);
      return {
        version: 1,
        projectId: id,
        assetId: requestedAssetId,
        groups: [{
          groupId,
          groupType: 'primary',
          purpose: 'primary',
          assetId: current.assetId,
          assetName: current.assetName,
          assetType: current.assetType,
          currentVersionId: current.imageId,
          currentVersion: versionDto(current, index, groupId),
          versionCount: versions.length,
          historyVersionCount: versions.length - 1
        }]
      };
    });
  };
  const getImageGroup = async ({ projectId, groupId } = {}) => withCachedIndex(
    projectId,
    ({ id, index }) => {
      const group = primaryGroupById(index, groupId);
      const history = group.versions
        .filter((item) => item.imageId !== group.current.imageId)
        .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt)
          || right.imageId.localeCompare(left.imageId));
      return {
        version: 1,
        projectId: id,
        groupId: group.groupId,
        groupType: 'primary',
        purpose: 'primary',
        assetId: group.current.assetId,
        assetName: group.current.assetName,
        assetType: group.current.assetType,
        currentVersionId: group.current.imageId,
        currentVersion: versionDto(group.current, index, group.groupId),
        historyVersions: history.map((item) => versionDto(item, index, group.groupId))
      };
    }
  );
  const getImageGroupCurrentVersion = async ({ projectId, groupId } = {}) => withCachedIndex(
    projectId,
    ({ id, index }) => {
      const group = primaryGroupById(index, groupId);
      return {
        version: 1,
        projectId: id,
        groupId: group.groupId,
        purpose: 'primary',
        currentVersionId: group.current.imageId,
        currentVersion: versionDto(group.current, index, group.groupId)
      };
    }
  );
  return Object.freeze({ listImageGroups, getImageGroup, getImageGroupCurrentVersion });
};
