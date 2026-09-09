export const WORKBOOK_ASSET_TYPES = Object.freeze([
  'characters',
  'creatures',
  'extras',
  'scenes',
  'props'
]);

const WORKBOOK_ASSET_TYPE_SET = new Set(WORKBOOK_ASSET_TYPES);
const WORKBOOK_SCOPE_RECEIPT_VERSION = 1;
const RECEIPT_FIELDS = Object.freeze([
  'assetTypes',
  'episodeEnd',
  'episodeStart',
  'mode',
  'sourceFingerprint',
  'updatedAt',
  'validationFingerprint',
  'version',
  'workbookSha256'
]);

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const hasExactFields = (value) => {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value).sort();
  return keys.length === RECEIPT_FIELDS.length
    && keys.every((key, index) => key === RECEIPT_FIELDS[index]);
};

const validAssetTypes = (values) => Array.isArray(values)
  && values.length > 0
  && values.every((value) => WORKBOOK_ASSET_TYPE_SET.has(value))
  && new Set(values).size === values.length;

export const parseWorkbookScopeReceipt = (receipt) => {
  const fullAssetTypes = JSON.stringify(receipt?.assetTypes) === JSON.stringify(WORKBOOK_ASSET_TYPES);
  if (!hasExactFields(receipt)
    || receipt.version !== WORKBOOK_SCOPE_RECEIPT_VERSION
    || !['scoped', 'full'].includes(receipt.mode)
    || !validAssetTypes(receipt.assetTypes)
    || !/^[a-f0-9]{64}$/iu.test(receipt.sourceFingerprint ?? '')
    || !/^[a-f0-9]{64}$/iu.test(receipt.validationFingerprint ?? '')
    || !/^[a-f0-9]{64}$/iu.test(receipt.workbookSha256 ?? '')
    || typeof receipt.updatedAt !== 'string'
    || !Number.isFinite(Date.parse(receipt.updatedAt))
    || (receipt.mode === 'full'
      ? receipt.episodeStart !== null || receipt.episodeEnd !== null || !fullAssetTypes
      : !Number.isInteger(receipt.episodeStart) || !Number.isInteger(receipt.episodeEnd)
        || receipt.episodeStart < 1 || receipt.episodeEnd > 10000
        || receipt.episodeStart > receipt.episodeEnd)) {
    throw new Error('资产表范围记录无效');
  }
  return Object.freeze({
    ...receipt,
    assetTypes: Object.freeze([...receipt.assetTypes])
  });
};

export const createWorkbookScopeReceipt = ({
  scope,
  sourceFingerprint,
  validationFingerprint,
  workbookSha256,
  updatedAt = new Date().toISOString()
}) => parseWorkbookScopeReceipt({
  version: WORKBOOK_SCOPE_RECEIPT_VERSION,
  mode: scope ? 'scoped' : 'full',
  episodeStart: scope?.episodeStart ?? null,
  episodeEnd: scope?.episodeEnd ?? null,
  assetTypes: scope ? [...scope.assetTypes] : [...WORKBOOK_ASSET_TYPES],
  sourceFingerprint,
  validationFingerprint,
  workbookSha256,
  updatedAt
});
