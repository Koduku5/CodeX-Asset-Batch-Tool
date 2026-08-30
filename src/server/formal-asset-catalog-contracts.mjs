import { createHash } from 'node:crypto';

const FORMAL_ASSET_CATEGORIES = new Set([
  'characters',
  'extras',
  'scenes',
  'props',
  'creatures'
]);
const FORMAL_ASSET_FIELDS = [
  'assetId',
  'category',
  'assetName',
  'productionNotes',
  'scriptSetting',
  'appearanceCount',
  'sourceOrder'
];
const PUBLICATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const REVISION_FIELDS = ['assets', 'kind', 'operationId', 'reference', 'source', 'version'];
const JOURNAL_FIELDS = [
  'expectedCurrentRef',
  'kind',
  'operationId',
  'phase',
  'reference',
  'revisionName',
  'stagingName',
  'version'
];

export class FormalAssetCatalogError extends Error {
  constructor(code, message, cause = null) {
    super(message, cause ? { cause } : undefined);
    this.name = 'FormalAssetCatalogError';
    this.code = code;
  }
}

export const failFormalAssetCatalog = (code, message, cause = null) => {
  throw new FormalAssetCatalogError(code, message, cause);
};

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const hasExactFields = (value, fields) => isRecord(value)
  && Object.keys(value).sort().join('\0') === [...fields].sort().join('\0');

const isNonBlankText = (value) => typeof value === 'string' && value.trim().length > 0;

const cloneJsonValue = (value, seen = new Set()) => {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) {
    if (seen.has(value)) failFormalAssetCatalog('FORMAL_ASSET_CANDIDATE_INVALID', '视觉资产扩展字段不能循环引用');
    seen.add(value);
    const clone = value.map((entry) => cloneJsonValue(entry, seen));
    seen.delete(value);
    return clone;
  }
  if (!isRecord(value)
    || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    failFormalAssetCatalog('FORMAL_ASSET_CANDIDATE_INVALID', '视觉资产扩展字段必须是普通 JSON 数据');
  }
  if (seen.has(value)) failFormalAssetCatalog('FORMAL_ASSET_CANDIDATE_INVALID', '视觉资产扩展字段不能循环引用');
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(value).some((key) => typeof key !== 'string'
    || descriptors[key]?.enumerable !== true
    || !Object.hasOwn(descriptors[key], 'value'))) {
    failFormalAssetCatalog('FORMAL_ASSET_CANDIDATE_INVALID', '视觉资产扩展字段必须是可枚举数据属性');
  }
  seen.add(value);
  const clone = Object.fromEntries(Object.keys(value).map((key) => [
    key,
    cloneJsonValue(descriptors[key].value, seen)
  ]));
  seen.delete(value);
  return clone;
};

const deepFreeze = (value) => {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
};

const canonicalJsonValue = (value) => {
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (isRecord(value)) return Object.fromEntries(
    Object.keys(value).sort().map((key) => [key, canonicalJsonValue(value[key])])
  );
  return value;
};

export const assetsSha256 = (assets) => createHash('sha256')
  .update(JSON.stringify(canonicalJsonValue(assets)), 'utf8')
  .digest('hex');

const normalizeAsset = (asset, source) => {
  if (!isRecord(asset) || FORMAL_ASSET_FIELDS.some((field) => !Object.hasOwn(asset, field))) {
    failFormalAssetCatalog('FORMAL_ASSET_RECORD_INCOMPLETE', '正式视觉资产记录缺少完整最小字段');
  }
  const clone = cloneJsonValue(asset);
  if (!isNonBlankText(clone.assetId)
    || !isNonBlankText(clone.assetName)
    || !isNonBlankText(clone.productionNotes)
    || !Number.isInteger(clone.sourceOrder)
    || clone.sourceOrder < 1) {
    failFormalAssetCatalog('FORMAL_ASSET_RECORD_INCOMPLETE', '正式视觉资产记录缺少完整最小字段');
  }
  if (!FORMAL_ASSET_CATEGORIES.has(clone.category)) {
    failFormalAssetCatalog('FORMAL_ASSET_CATEGORY_INVALID', '正式视觉资产类别无效');
  }
  const internalFieldsValid = source !== 'internal'
    || (isNonBlankText(clone.scriptSetting)
      && Number.isInteger(clone.appearanceCount)
      && clone.appearanceCount >= 0);
  const externalFieldsValid = source !== 'external'
    || ((clone.scriptSetting === null || typeof clone.scriptSetting === 'string')
      && (clone.appearanceCount === null
        || (Number.isInteger(clone.appearanceCount) && clone.appearanceCount >= 0)));
  if (!internalFieldsValid || !externalFieldsValid) {
    failFormalAssetCatalog('FORMAL_ASSET_RECORD_INCOMPLETE', '正式视觉资产来源必填字段不完整');
  }
  return clone;
};

export const normalizePublicationCandidate = (candidate, errorCode = 'FORMAL_ASSET_CANDIDATE_INVALID') => {
  if (!isRecord(candidate)
    || !['internal', 'external'].includes(candidate.source)
    || !Array.isArray(candidate.assets)) {
    failFormalAssetCatalog(errorCode, '正式视觉资产 publication candidate 结构无效');
  }
  const seenAssetIds = new Set();
  const assets = candidate.assets.map((asset) => {
    let normalized;
    try {
      normalized = normalizeAsset(asset, candidate.source);
    } catch (error) {
      if (errorCode === 'FORMAL_ASSET_REVISION_CORRUPT' && error instanceof FormalAssetCatalogError) {
        failFormalAssetCatalog(errorCode, '正式视觉资产 revision 内容无效', error);
      }
      throw error;
    }
    if (seenAssetIds.has(normalized.assetId)) {
      failFormalAssetCatalog(
        errorCode === 'FORMAL_ASSET_REVISION_CORRUPT' ? errorCode : 'FORMAL_ASSET_DUPLICATE_ID',
        '正式视觉资产 ID 在目录内必须全局唯一'
      );
    }
    seenAssetIds.add(normalized.assetId);
    return normalized;
  });
  return deepFreeze({ source: candidate.source, assets });
};

export const validatePublicationReference = (
  value,
  errorCode = 'FORMAL_ASSET_REFERENCE_INVALID'
) => {
  if (!hasExactFields(value, ['assetsSha256', 'publicationId'])
    || !PUBLICATION_ID.test(value.publicationId)
    || !SHA256.test(value.assetsSha256)) {
    failFormalAssetCatalog(errorCode, '正式视觉资产 publication 引用无效');
  }
  return Object.freeze({
    publicationId: value.publicationId,
    assetsSha256: value.assetsSha256
  });
};

export const referencesMatch = (expectedReference, currentReference) => expectedReference === null
  ? currentReference === null
  : currentReference !== null
    && expectedReference.publicationId === currentReference.publicationId
    && expectedReference.assetsSha256 === currentReference.assetsSha256;

export const validateOperationId = (value, errorCode = 'FORMAL_ASSET_OPERATION_INVALID') => {
  if (typeof value !== 'string' || value.trim().length === 0) {
    failFormalAssetCatalog(errorCode, '正式视觉资产 publication operationId 无效');
  }
  return value;
};

export const makePublicationRevision = ({ candidate, operationId, publicationId }) => {
  const reference = Object.freeze({
    publicationId,
    assetsSha256: assetsSha256(candidate.assets)
  });
  return deepFreeze({
    version: 1,
    kind: 'formal-asset-catalog-revision',
    reference,
    source: candidate.source,
    operationId,
    assets: candidate.assets
  });
};

export const validatePublicationRevision = (value, expectedReference = null) => {
  if (!hasExactFields(value, REVISION_FIELDS)
    || value.version !== 1
    || value.kind !== 'formal-asset-catalog-revision') {
    failFormalAssetCatalog('FORMAL_ASSET_REVISION_CORRUPT', '正式视觉资产 revision 信封无效');
  }
  const reference = validatePublicationReference(value.reference, 'FORMAL_ASSET_REVISION_CORRUPT');
  validateOperationId(value.operationId, 'FORMAL_ASSET_REVISION_CORRUPT');
  const candidate = normalizePublicationCandidate(
    { source: value.source, assets: value.assets },
    'FORMAL_ASSET_REVISION_CORRUPT'
  );
  if ((expectedReference !== null && !referencesMatch(expectedReference, reference))
    || assetsSha256(candidate.assets) !== reference.assetsSha256) {
    failFormalAssetCatalog('FORMAL_ASSET_REVISION_CORRUPT', '正式视觉资产 revision 摘要不匹配');
  }
  return deepFreeze({
    version: 1,
    kind: 'formal-asset-catalog-revision',
    reference,
    source: candidate.source,
    operationId: value.operationId,
    assets: candidate.assets
  });
};

export const validatePublicationJournal = (value) => {
  if (!hasExactFields(value, JOURNAL_FIELDS)
    || value.version !== 1
    || value.kind !== 'formal-asset-catalog-publication'
    || !['prepared', 'revision_installed'].includes(value.phase)) {
    failFormalAssetCatalog('FORMAL_ASSET_RECOVERY_REQUIRED', '正式视觉资产 publication journal 无效');
  }
  const reference = validatePublicationReference(value.reference, 'FORMAL_ASSET_RECOVERY_REQUIRED');
  const expectedCurrentRef = value.expectedCurrentRef === null
    ? null
    : validatePublicationReference(value.expectedCurrentRef, 'FORMAL_ASSET_RECOVERY_REQUIRED');
  validateOperationId(value.operationId, 'FORMAL_ASSET_RECOVERY_REQUIRED');
  const expectedName = `${reference.publicationId}.json`;
  if (value.revisionName !== expectedName || value.stagingName !== expectedName) {
    failFormalAssetCatalog('FORMAL_ASSET_RECOVERY_REQUIRED', '正式视觉资产 publication journal 路径绑定无效');
  }
  return deepFreeze({ ...value, reference, expectedCurrentRef });
};
