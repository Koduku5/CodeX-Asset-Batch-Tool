import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { validateImportance } from './asset-importance.mjs';
import { matchesAssetId } from './pipeline-runtime/asset-id-contract.mjs';

export const CURRENT_FORMAL_ASSETS_VERSION = 2;
export const CURRENT_FORMAL_ASSETS_KIND = 'formal-assets-current';
export const CURRENT_FORMAL_ASSET_CATEGORIES = Object.freeze([
  'characters', 'creatures', 'extras', 'scenes', 'props'
]);

const MAX_FORMAL_ASSETS_BYTES = 128 * 1024 * 1024;
const MAX_FORMAL_ASSETS = 50_000;
const MAX_ASSET_NAME_LENGTH = 200;
const MAX_SCRIPT_SETTING_LENGTH = 64 * 1024;
const MAX_PRODUCTION_NOTES_LENGTH = 1024 * 1024;
const DOCUMENT_KEYS = ['assets', 'kind', 'version'];
const BASE_ASSET_KEYS = [
  'appearanceCount', 'assetId', 'assetName', 'category', 'scriptSetting', 'sourceOrder'
];
const NOTED_ASSET_KEYS = [...BASE_ASSET_KEYS, 'productionNotes'];
const CATEGORY_TO_SHEET = Object.freeze({
  characters: '角色', creatures: '生物', extras: '群演', scenes: '场景', props: '道具'
});
const SHEET_TO_CATEGORY = Object.freeze(Object.fromEntries(
  Object.entries(CATEGORY_TO_SHEET).map(([category, sheet]) => [sheet, category])
));

export class FormalAssetsContractError extends Error {
  constructor(message, { cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'FormalAssetsContractError';
    this.code = 'FORMAL_ASSETS_INVALID';
  }
}

const fail = (message, options) => { throw new FormalAssetsContractError(message, options); };
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, keys) => isObject(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
const cleanText = (value) => typeof value === 'string' ? value.normalize('NFC').trim() : '';
const serializedSha256 = (value) => createHash('sha256').update(value).digest('hex');

const normalizeAsset = (asset, index) => {
  const hasNotes = isObject(asset) && Object.hasOwn(asset, 'productionNotes');
  const hasImportance = isObject(asset) && Object.hasOwn(asset, 'importance');
  const hasRoleIdentity = isObject(asset) && Object.hasOwn(asset, 'roleIdentity');
  if (hasRoleIdentity && (typeof asset.roleIdentity !== 'string' || asset.roleIdentity.length > MAX_SCRIPT_SETTING_LENGTH)) fail('角色身份必须是有效文本');
  if (!exactKeys(asset, [...(hasNotes ? NOTED_ASSET_KEYS : BASE_ASSET_KEYS), ...(hasImportance ? ['importance'] : []), ...(hasRoleIdentity ? ['roleIdentity'] : [])])) {
    fail(`正式资产第 ${index + 1} 项字段不符合当前合同`);
  }
  const category = cleanText(asset.category);
  if (hasImportance) validateImportance(asset.importance);
  const assetId = cleanText(asset.assetId);
  const assetName = cleanText(asset.assetName);
  const scriptSetting = typeof asset.scriptSetting === 'string'
    ? asset.scriptSetting.normalize('NFC').trim()
    : null;
  const productionNotes = hasNotes ? cleanText(asset.productionNotes) : null;
  if (!CURRENT_FORMAL_ASSET_CATEGORIES.includes(category)) {
    fail(`正式资产第 ${index + 1} 项 category 无效`);
  }
  if (!matchesAssetId(CATEGORY_TO_SHEET[category], assetId, { externalAssetSource: true })) {
    fail(`正式资产第 ${index + 1} 项 assetId 与 category 不匹配`);
  }
  if (!assetName || assetName.length > MAX_ASSET_NAME_LENGTH) {
    fail(`正式资产第 ${index + 1} 项 assetName 无效`);
  }
  if (scriptSetting === null || scriptSetting.length > MAX_SCRIPT_SETTING_LENGTH) {
    fail(`正式资产第 ${index + 1} 项 scriptSetting 无效`);
  }
  if (asset.appearanceCount !== null
    && (!Number.isSafeInteger(asset.appearanceCount) || asset.appearanceCount < 1)) {
    fail(`正式资产第 ${index + 1} 项 appearanceCount 必须是正整数或 null`);
  }
  if (asset.sourceOrder !== index + 1) {
    fail(`正式资产第 ${index + 1} 项 sourceOrder 必须全局连续`);
  }
  if (hasNotes && (!productionNotes || productionNotes.length > MAX_PRODUCTION_NOTES_LENGTH)) {
    fail(`正式资产第 ${index + 1} 项 productionNotes 必须是非空文本`);
  }
  return Object.freeze({
    assetId,
    category,
    assetName,
    scriptSetting,
    ...(hasRoleIdentity ? { roleIdentity: cleanText(asset.roleIdentity) } : {}),
    appearanceCount: asset.appearanceCount,
    sourceOrder: asset.sourceOrder,
    ...(hasImportance ? { importance: structuredClone(asset.importance) } : {}),
    ...(hasNotes ? { productionNotes } : {})
  });
};

export const createCurrentFormalAssetsDocument = (assets) => {
  if (!Array.isArray(assets) || assets.length > MAX_FORMAL_ASSETS) {
    fail(`正式资产 assets 必须是最多 ${MAX_FORMAL_ASSETS} 项的数组`);
  }
  const normalized = assets.map(normalizeAsset);
  const ids = new Set();
  for (const asset of normalized) {
    if (ids.has(asset.assetId)) fail(`正式资产 assetId 重复：${asset.assetId}`);
    ids.add(asset.assetId);
  }
  return Object.freeze({
    version: CURRENT_FORMAL_ASSETS_VERSION,
    kind: CURRENT_FORMAL_ASSETS_KIND,
    assets: Object.freeze(normalized)
  });
};

export const validateCurrentFormalAssetsDocument = (value) => {
  if (!exactKeys(value, DOCUMENT_KEYS)
    || value.version !== CURRENT_FORMAL_ASSETS_VERSION
    || value.kind !== CURRENT_FORMAL_ASSETS_KIND) {
    fail('正式资产 current 信封无效');
  }
  const normalized = createCurrentFormalAssetsDocument(value.assets);
  if (!isDeepStrictEqual(normalized, value)) {
    fail('正式资产 current 必须使用规范化字段值');
  }
  return true;
};

export const formalAssetsDocumentBySheet = (document) => {
  validateCurrentFormalAssetsDocument(document);
  const bySheet = new Map(Object.values(CATEGORY_TO_SHEET).map((sheet) => [sheet, []]));
  for (const asset of document.assets) {
    bySheet.get(CATEGORY_TO_SHEET[asset.category]).push(Object.freeze({
      assetId: asset.assetId,
      assetName: asset.assetName,
      scriptSetting: asset.scriptSetting,
      ...(Object.hasOwn(asset, 'roleIdentity') ? { roleIdentity: asset.roleIdentity } : {}),
      appearanceCount: asset.appearanceCount,
      sourceOrder: asset.sourceOrder,
      rowNumber: asset.sourceOrder + 1,
      ...(asset.importance ? { importance: structuredClone(asset.importance) } : {}),
      ...(Object.hasOwn(asset, 'productionNotes')
        ? { productionNotes: asset.productionNotes }
        : {})
    }));
  }
  return bySheet;
};

export const normalizeExternalRegistrationToFormalAssets = (registration) => {
  if (!isObject(registration) || !isObject(registration.assets)) {
    fail('外部资产注册无法规范化为当前正式资产');
  }
  let sourceOrder = 0;
  const assets = Object.entries(SHEET_TO_CATEGORY).flatMap(([sheet, category]) => {
    const records = registration.assets[sheet];
    if (!Array.isArray(records)) fail(`外部资产注册缺少 ${sheet} 数组`);
    return records.map((record) => ({
      assetId: record.assetId,
      category,
      assetName: record.assetName,
      scriptSetting: cleanText(record.scriptSetting),
      ...(Object.hasOwn(record, 'roleIdentity') ? { roleIdentity: cleanText(record.roleIdentity) } : {}),
      appearanceCount: Number.isSafeInteger(record.appearanceCount) && record.appearanceCount > 0
        ? record.appearanceCount
        : null,
      sourceOrder: ++sourceOrder,
      productionNotes: record.productionNotes,
      ...(record.importance ? { importance: validateImportance(record.importance) } : {})
    }));
  });
  if (Number.isInteger(registration.assetCount) && registration.assetCount !== assets.length) {
    fail('外部资产注册数量与正式资产字段不一致');
  }
  return createCurrentFormalAssetsDocument(assets);
};

export const readCurrentFormalAssetsFile = async (target, { optional = true } = {}) => {
  let info;
  try {
    info = await lstat(target);
  } catch (error) {
    if (error?.code === 'ENOENT' && optional) return null;
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > MAX_FORMAL_ASSETS_BYTES) {
    fail('正式资产 current 文件不是安全的有界普通文件');
  }
  const bytes = await readFile(target);
  let document;
  try {
    document = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/u, ''));
  } catch (cause) {
    fail('正式资产 current 文件不是有效 JSON', { cause });
  }
  validateCurrentFormalAssetsDocument(document);
  return Object.freeze({
    document: structuredClone(document),
    sha256: serializedSha256(bytes)
  });
};
