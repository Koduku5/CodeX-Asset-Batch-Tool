import { GALLERY_TYPES, IMAGE_ID_PATTERN, PROJECT_ID_PATTERN, SHA256_PATTERN,
  galleryAssetIdMatchesType } from './constants.mjs';
import { isObject } from './receipt-contracts.mjs';
import { fail } from './errors.mjs';

export const STYLE_ID_PATTERN = /^style-[a-f0-9]{32}$/u;
const invalid = () => fail('INVALID_GALLERY_STYLE', '图库造型登记无效', { status: 422 });
const text = (value, max = 256) => typeof value === 'string' && value.trim()
  && value === value.trim() && value.length <= max && !value.includes('\0');
// Legacy receipt text is already normalized by its own versioned contract.
const legacyText = (value, maxBytes) => typeof value === 'string' && value.trim()
  && value === value.trim() && Buffer.byteLength(value, 'utf8') <= maxBytes;
const season = (value) => value === null || Number.isSafeInteger(value) && value > 0;
const projectId = (value) => typeof value === 'string' && PROJECT_ID_PATTERN.test(value);

export const assertStyleId = (value) => {
  if (typeof value !== 'string' || !STYLE_ID_PATTERN.test(value)) invalid();
  return value;
};

export const normalizeStyle = (value) => {
  if (!isObject(value)) invalid();
  assertStyleId(value.galleryStyleId);
  const legacy = value.legacyAssetKey !== undefined;
  if (!text(value.entityId) || !legacyText(value.name, 1024)
    || !legacy && value.name.includes('\0') || !GALLERY_TYPES.includes(value.assetType)
    || typeof value.description !== 'string' || value.description.length > 65536
    || !Number.isFinite(Date.parse(value.createdAt))) invalid();
  const source = value.creationSource;
  if (!isObject(source) || !projectId(source.projectId)
    || !season(source.seasonNumber)) invalid();
  assertStyleId(source.galleryStyleId);
  const binding = value.firstFormalBinding;
  if (binding !== null && (!isObject(binding) || !projectId(binding.projectId)
    || !season(binding.seasonNumber) || binding.assetType === 'external'
    || binding.assetType !== value.assetType
    || !(legacy ? legacyText(binding.assetId, 256)
      : galleryAssetIdMatchesType(binding.assetType, binding.assetId)))) invalid();
  if (legacy && !legacyText(value.legacyAssetKey, 512)) invalid();
  const reference = value.sourceReference ?? null;
  if (reference !== null && (!isObject(reference) || !projectId(reference.projectId)
    || typeof reference.imageId !== 'string' || !IMAGE_ID_PATTERN.test(reference.imageId)
    || typeof reference.sha256 !== 'string' || !SHA256_PATTERN.test(reference.sha256))) invalid();
  if (reference !== null) {
    assertStyleId(reference.galleryStyleId);
    if (reference.galleryStyleId === value.galleryStyleId
      && reference.projectId === source.projectId) invalid();
  }
  if (value.parentImageId !== undefined) invalid();
  return {
    galleryStyleId: value.galleryStyleId,
    entityId: value.entityId,
    name: value.name,
    description: value.description,
    assetType: value.assetType,
    creationSource: { projectId: source.projectId, seasonNumber: source.seasonNumber,
      galleryStyleId: source.galleryStyleId },
    firstFormalBinding: binding === null ? null : {
      projectId: binding.projectId, seasonNumber: binding.seasonNumber,
      assetType: binding.assetType, assetId: binding.assetId
    },
    sourceReference: reference === null ? null : {
      projectId: reference.projectId, galleryStyleId: reference.galleryStyleId,
      imageId: reference.imageId, sha256: reference.sha256
    },
    createdAt: value.createdAt,
    ...(value.entityName === undefined ? {} : { entityName: text(value.entityName, 1024) ? value.entityName : invalid() }),
    ...(value.legacyAssetKey === undefined ? {} : { legacyAssetKey: value.legacyAssetKey })
  };
};
