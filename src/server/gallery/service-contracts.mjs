import { createHash } from 'node:crypto';
import { MAX_GALLERY_IMAGE_BATCH_ITEMS } from '../../shared/gallery-batch-contract.mjs';
import {
  IMAGE_ID_PATTERN,
  PROJECT_ID_PATTERN
} from './constants.mjs';
import { fail } from './errors.mjs';
import { IMAGE_GROUP_ID_PATTERN } from './identity-contracts.mjs';
import { makeImportedImageId } from './receipt-contracts.mjs';

export { IMAGE_GROUP_ID_PATTERN } from './identity-contracts.mjs';

export const makePrimaryImageGroupId = (assetKey) => (
  `grp-${createHash('sha256').update('primary').update('\0').update(assetKey).digest('hex')}`
);

export const makeDerivedImageGroupId = (assetKey, purpose) => (
  `grp-${createHash('sha256')
    .update('derived')
    .update('\0')
    .update(assetKey)
    .update('\0')
    .update(purpose)
    .digest('hex')}`
);

export const imageGroupIdForReceipt = (receipt) => (
  receipt.imageOwner?.productId ?? ((receipt.outputPurpose ?? 'primary') === 'primary'
    ? makePrimaryImageGroupId(receipt.assetKey)
    : makeDerivedImageGroupId(receipt.assetKey, receipt.outputPurpose))
);

export const assertProjectId = (value) => {
  if (typeof value !== 'string' || !PROJECT_ID_PATTERN.test(value)) {
    fail('INVALID_PROJECT_ID', '项目编号格式无效');
  }
  return value;
};

export const assertImageId = (value) => {
  if (typeof value !== 'string' || !IMAGE_ID_PATTERN.test(value)) {
    fail('INVALID_GALLERY_IMAGE_ID', '图库 imageId 格式无效');
  }
  return value;
};

export const normalizeImageIds = (value) => {
  if (!Array.isArray(value) || value.length < 1
    || value.length > MAX_GALLERY_IMAGE_BATCH_ITEMS) {
    fail(
      'INVALID_GALLERY_SELECTION',
      `图库图片选择必须包含 1 至 ${MAX_GALLERY_IMAGE_BATCH_ITEMS} 张图片`
    );
  }
  const ids = value.map(assertImageId);
  if (new Set(ids).size !== ids.length) {
    fail('INVALID_GALLERY_SELECTION', '返修图片选择不得包含重复 imageId');
  }
  return ids;
};

export const normalizeClock = (clock) => {
  const value = clock();
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError('clock must return a valid date');
  return date.toISOString();
};

export const reviewStatus = (receipt, index) => {
  const groupId = receipt.groupId ?? imageGroupIdForReceipt(receipt);
  if (index.currentByGroup[groupId] === receipt.imageId) return 'current';
  if ((receipt.imageOwner || (receipt.outputPurpose ?? 'primary') === 'primary')
    && receipt.storedStatus === 'pending'
    && !index.approvedImageIds.includes(receipt.imageId)) {
    return 'pending';
  }
  return 'history';
};

export const findReceipt = (index, imageId) => {
  const receipt = index.receipts.find((item) => item.imageId === imageId);
  if (!receipt) fail('GALLERY_IMAGE_NOT_FOUND', '图库图片不存在', { status: 404 });
  return receipt;
};

export const sourceCoverageKey = (receipt) => [
  receipt.assetKey,
  receipt.source.path,
  receipt.source.sha256,
  receipt.source.size
].join('\0');

export const generationCoverage = (receipts) => new Set([...receipts.values()]
  .filter((receipt) => (['builtin', 'api'].includes(receipt.backend) || receipt.originKind === 'cross_season')
    && receipt.parentImageId === null
    && receipt.imageId !== makeImportedImageId({
      assetKey: receipt.assetKey,
      sha256: receipt.source.sha256
    }))
  .map(sourceCoverageKey));
