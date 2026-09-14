import {
  ASSET_TYPES,
  BATCH_ID,
  createGalleryDtoValidators,
  createGalleryImageGroupValidators,
  DERIVATION_PRESET_ID,
  IMAGE_GROUP_ID,
  IMAGE_ID
} from './gallery-adapter-dto.mjs';

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;

export { ASSET_TYPES, BATCH_ID, DERIVATION_PRESET_ID, IMAGE_GROUP_ID, IMAGE_ID };
export const DISPATCH_MODES = new Set(['codex-desktop-task', 'clipboard-fallback']);

export class GalleryAdapterError extends Error {
  constructor(code, message, cause = null) {
    super(message);
    this.name = 'GalleryAdapterError';
    this.code = code;
    this.cause = cause;
  }
}

export const fail = (code, message, cause) => {
  throw new GalleryAdapterError(code, message, cause);
};

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export const exactKeys = (value, keys) => isObject(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');

export const projectId = (value) => {
  if (typeof value !== 'string' || !PROJECT_ID.test(value)) fail('INVALID_PROJECT_ID', '项目编号无效');
  return value;
};

export const responseId = (value, label, pattern) => {
  if (typeof value !== 'string' || !pattern.test(value)) fail('INVALID_RESPONSE', `${label}无效`);
  return value;
};

export const requestedId = (value, label, code, pattern) => {
  if (typeof value !== 'string' || !pattern.test(value)) fail(code, `${label}无效`);
  return value;
};

export const requestedAssetId = (value) => {
  if (typeof value !== 'string' || !value.trim() || value.length > 128
    || value.includes('\0') || value.includes('/')) {
    fail('INVALID_GALLERY_ASSET_ID', '图库资产编号无效');
  }
  return value;
};

const boundedText = (value, label, { max = 32767, empty = false } = {}) => {
  if (typeof value !== 'string' || (!empty && !value.trim()) || value.length > max || value.includes('\0')) {
    fail('INVALID_RESPONSE', `${label}无效`);
  }
  return value;
};

const nullableText = (value, label, max = 32767) => value === undefined || value === null || value === ''
  ? null
  : boundedText(value, label, { max });

export const count = (value, label) => Number.isSafeInteger(value) && value >= 0
  ? value
  : fail('INVALID_RESPONSE', `${label}无效`);

const dimension = (value, label) => value === null
  ? null
  : Number.isSafeInteger(value) && value > 0
    ? value
    : fail('INVALID_RESPONSE', `${label}无效`);

const enumValue = (value, values, label) => values.has(value)
  ? value
  : fail('INVALID_RESPONSE', `${label}无效`);

const hasOnlyKeys = (value, required, optional = []) => isObject(value)
  && required.every((key) => Object.hasOwn(value, key))
  && Object.keys(value).every((key) => required.includes(key) || optional.includes(key));

export const {
  validateCurrentReceipt,
  validateDerivedGroupRevisionReceipt,
  validateDerivationPresetList,
  validateDerivationReceipt,
  validateImageDetail,
  validatePage,
  validatePoolConfig,
  validateRevisionBatchList,
  validateRevisionBatchStatus,
  validateRevisionReceipt,
  validateRevisionReference,
  validateState,
  validateVersion,
  validateVersionPage
} = createGalleryDtoValidators({
  exactKeys,
  hasOnlyKeys,
  projectId,
  responseId,
  boundedText,
  nullableText,
  count,
  dimension,
  enumValue,
  fail
});

export const {
  validateImageGroupCurrentVersion,
  validateImageGroupDetail,
  validateImageGroupHistoryPage,
  validateImageGroupList
} = createGalleryImageGroupValidators({
  exactKeys,
  projectId,
  responseId,
  boundedText,
  count,
  enumValue,
  fail,
  imageIdPattern: IMAGE_ID,
  assetTypes: ASSET_TYPES,
  validateVersion
});

export const envelope = (payload, validator, label) => {
  if (!exactKeys(payload, ['ok', 'data']) || payload.ok !== true) {
    fail('INVALID_RESPONSE', `${label}响应无效`);
  }
  return validator(payload.data);
};
