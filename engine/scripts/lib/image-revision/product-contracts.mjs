import { makePrimaryImageGroupId } from '../../../../src/shared/gallery-primary-identity.mjs';
import { canonicalSha256, hasExactKeys } from '../pipeline_runtime.mjs';
import { IMAGE_ID_PATTERN, SHA256_PATTERN } from './constants.mjs';

export const PRODUCT_ID_PATTERN = /^grp-[a-f0-9]{64}$/u;
const STYLE_ID_PATTERN = /^style-[a-f0-9]{32}$/u;
export const makeProductId = (batchId, sourceImageId) => `grp-${canonicalSha256(['product-v1', batchId, sourceImageId])}`;

export const validateImageOwner = (value) => {
  if (!hasExactKeys(value, ['version', 'productId', 'galleryStyleId', 'purpose'])
    || value.version !== 1 || !PRODUCT_ID_PATTERN.test(value.productId)
    || !STYLE_ID_PATTERN.test(value.galleryStyleId)
    || !['primary', 'turnaround', 'supplementary'].includes(value.purpose)) throw new Error('独立产物归属无效');
  return Object.freeze({ ...value });
};

export const validateProductReference = (value) => {
  if (!hasExactKeys(value, ['imageId', 'galleryStyleId', 'productId', 'sha256', 'size'])
    || !IMAGE_ID_PATTERN.test(value.imageId) || !STYLE_ID_PATTERN.test(value.galleryStyleId)
    || !PRODUCT_ID_PATTERN.test(value.productId) || !SHA256_PATTERN.test(value.sha256)
    || !Number.isSafeInteger(value.size) || value.size <= 0) throw new Error('具体图片参考快照无效');
  return Object.freeze({ ...value });
};

export const normalizeProductParameters = (value = { aspectRatio: 'auto' }) => {
  if (!hasExactKeys(value, ['aspectRatio'])
    || !['auto', '1:1', '3:2', '2:3', '16:9', '9:16', '4:3', '3:4'].includes(value.aspectRatio)) {
    throw new Error('衍生画幅参数无效');
  }
  return Object.freeze({ ...value });
};

export const productInstruction = (value) => {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 30_000) {
    throw new Error('制作要求不能为空或超过 20000 字符');
  }
  return value.trim();
};

export const buildProductPrompt = ({ operation, revisionInstruction, parameters }) => [
  operation === 'derivation' ? '根据唯一提供的选定参考图片，制作一份独立补充图片。' : '在唯一提供的选定图片版本上返修。',
  '以参考图中的主体身份和视觉特征为依据。',
  '本次制作要求：', productInstruction(revisionInstruction),
  operation === 'derivation_revision' ? '未点名修改的画面内容保持不变。' : '本次要求决定需要改变的内容。',
  parameters.aspectRatio === 'auto' ? '画幅根据制作要求确定。' : `目标画幅比例：${parameters.aspectRatio}。`,
  '输出一张完整 PNG。'
].join('\n');

export function assertProductAssetOwnership({ imageOwner, assetKey, assetId }) {
  if (imageOwner.purpose === 'primary' && imageOwner.productId !== makePrimaryImageGroupId(assetKey)
    || /^style-[a-f0-9]{32}$/u.test(assetId) && imageOwner.galleryStyleId !== assetId) {
    throw new Error('产物与目标造型主图身份不一致');
  }
}
