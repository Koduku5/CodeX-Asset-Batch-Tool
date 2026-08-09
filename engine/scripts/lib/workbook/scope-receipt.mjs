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

export const parseWorkbookScope = (values) => {
  if (values.length === 1) return null;
  if (values.length !== 4) {
    throw new Error('用法：node build_workbook.mjs <skill-root> [--episode-start=N --episode-end=N --asset-types=types]');
  }
  const options = new Map();
  for (const value of values.slice(1)) {
    const match = /^--(episode-start|episode-end|asset-types)=(.+)$/u.exec(value);
    if (!match || options.has(match[1])) throw new Error('局部资产表参数无效或重复');
    options.set(match[1], match[2]);
  }
  if (options.size !== 3) throw new Error('局部资产表必须同时指定起止集数和资产类型');
  const episodeStart = Number(options.get('episode-start'));
  const episodeEnd = Number(options.get('episode-end'));
  const assetTypes = options.get('asset-types').split(',');
  if (!Number.isInteger(episodeStart) || !Number.isInteger(episodeEnd)
    || episodeStart < 1 || episodeEnd > 10000 || episodeStart > episodeEnd
    || !validAssetTypes(assetTypes)) {
    throw new Error('局部资产表必须使用有效的闭区间集数和至少一种不重复的资产类型');
  }
  return Object.freeze({ episodeStart, episodeEnd, assetTypes: Object.freeze(assetTypes) });
};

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
