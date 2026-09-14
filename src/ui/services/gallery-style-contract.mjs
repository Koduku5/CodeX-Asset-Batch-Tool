import { fail, projectId, IMAGE_ID, ASSET_TYPES } from './gallery-adapter-contracts.mjs';

const styleId = (value) => typeof value === 'string' && /^style-[a-f0-9]{32}$/u.test(value);
const text = (value, maximum) => typeof value === 'string' && value.length <= maximum && !value.includes('\0');
const season = (value) => value === null || Number.isSafeInteger(value) && value > 0;
const source = (value) => value && (projectId(value.projectId), styleId(value.galleryStyleId));
const reference = (value) => source(value) && IMAGE_ID.test(value.imageId) && /^[a-f0-9]{64}$/u.test(value.sha256);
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
      || !(style.imageAssetId === undefined || text(style.imageAssetId, 256) && style.imageAssetId)
      || !(style.currentImageId === null || IMAGE_ID.test(style.currentImageId))
      || !(style.coverImageId === undefined || style.coverImageId === null || IMAGE_ID.test(style.coverImageId))
      || style.entity?.entityId !== style.entityId || !text(style.entity.name, 1024)
      || !(style.entity.defaultStyleId === null || styleId(style.entity.defaultStyleId))
      || !text(style.entity.defaultReason, 65536)) invalid();
    ids.add(style.galleryStyleId);
    if (style.creationSource !== undefined && (!source(style.creationSource) || !season(style.creationSource.seasonNumber))
      || style.firstFormalBinding != null && (!text(style.firstFormalBinding.assetId, 256)
        || !season(style.firstFormalBinding.seasonNumber) || !ASSET_TYPES.has(style.firstFormalBinding.assetType))
      || style.sourceReference != null && !reference(style.sourceReference)
      || style.currentImageSource != null && !reference(style.currentImageSource)) invalid();
    if (style.firstFormalBinding) projectId(style.firstFormalBinding.projectId);
    return Object.freeze({ ...style, entity: Object.freeze({ ...style.entity }) });
  });
  return Object.freeze({ version: 1, projectId: value.projectId, styles: Object.freeze(styles) });
};

export const validateSeriesStyleCatalog = (value) => {
  if (value?.version !== 1 || !/^[a-f0-9]{64}$/u.test(value.generation ?? '')
    || !Array.isArray(value.styles)) fail('INVALID_RESPONSE', '系列造型目录无效');
  const adapted = value.styles.map((style) => {
    if (!style.creationSource || typeof style.owned !== 'boolean' || typeof style.waiting !== 'boolean'
      || typeof style.sourceUpdated !== 'boolean' || !(style.localStyleId === null || styleId(style.localStyleId))
      || !(style.localImageId === null || IMAGE_ID.test(style.localImageId))
      || !(style.sharedImageId === null || /^image-[a-f0-9]{64}$/u.test(style.sharedImageId))) fail('INVALID_RESPONSE', '系列接图状态无效');
    if (style.usedSeasons !== undefined && (!Array.isArray(style.usedSeasons) || style.usedSeasons.some((entry) =>
      !entry || (projectId(entry.projectId), !Number.isSafeInteger(entry.seasonNumber) || entry.seasonNumber < 1)))) fail('INVALID_RESPONSE', '系列使用季无效');
    return { ...style, assetId: style.firstFormalBinding?.assetId ?? null,
      entity: { entityId: style.entityId, name: style.entityName, defaultStyleId: null, defaultReason: '查看历季造型' } };
  });
  return { ...validateStyleCatalog({ ...value, styles: adapted }), generation: value.generation };
};

export const validateSeriesGalleryHead = (value) => {
  if (value?.version !== 1 || !/^[a-f0-9]{64}$/u.test(value.generation ?? '')) {
    fail('INVALID_RESPONSE', '系列图库版本无效');
  }
  projectId(value.projectId);
  return Object.freeze({ version: 1, projectId: value.projectId, generation: value.generation });
};
