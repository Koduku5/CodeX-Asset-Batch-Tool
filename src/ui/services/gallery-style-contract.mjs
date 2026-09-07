import { fail, projectId, IMAGE_ID, ASSET_TYPES } from './gallery-adapter-contracts.mjs';

const styleId = (value) => typeof value === 'string' && /^style-[a-f0-9]{32}$/u.test(value);
const text = (value, maximum) => typeof value === 'string' && value.length <= maximum && !value.includes('\0');
export const validateStyleCatalog = (value) => {
  const invalid = () => fail('INVALID_RESPONSE', '图库造型目录无效');
  if (value?.version !== 1 || !Array.isArray(value.styles)) invalid();
  projectId(value.projectId);
  const ids = new Set();
  const styles = value.styles.map((style) => {
    if (!styleId(style?.galleryStyleId) || ids.has(style.galleryStyleId)
      || !text(style.entityId, 256) || !style.entityId || !text(style.name, 1024) || !style.name
      || !text(style.description, 65536) || !ASSET_TYPES.has(style.assetType)
      || !(style.assetId === null || text(style.assetId, 256) && style.assetId)
      || !(style.currentImageId === null || IMAGE_ID.test(style.currentImageId))
      || !(style.coverImageId === undefined || style.coverImageId === null || IMAGE_ID.test(style.coverImageId))
      || style.entity?.entityId !== style.entityId || !text(style.entity.name, 1024)
      || !(style.entity.defaultStyleId === null || styleId(style.entity.defaultStyleId))
      || !text(style.entity.defaultReason, 65536)) invalid();
    ids.add(style.galleryStyleId);
    return Object.freeze({ ...style, entity: Object.freeze({ ...style.entity }) });
  });
  return Object.freeze({ version: 1, projectId: value.projectId, styles: Object.freeze(styles) });
};
