import fs from "node:fs/promises";

import { cleanText, isObject, readJsonFile } from "./pipeline_runtime.mjs";
import { screenplayStoragePaths } from "./project-storage-layout.mjs";
import {
  withRecoveredPipelineTransactionSnapshot
} from "./pipeline-runtime/transaction-protocol.mjs";
import {
  formalAssetsDocumentBySheet,
  readCurrentFormalAssetsFile
} from "./formal-assets-contract.mjs";
import {
  EXTERNAL_ASSET_SHEET_ORDER,
  validateExternalAssetRegistration
} from "./workbook/external-asset-registration.mjs";

const sameSheetOrder = (sheetOrder) => (
  JSON.stringify(sheetOrder) === JSON.stringify(EXTERNAL_ASSET_SHEET_ORDER)
);

const ASSET_TABLE_SOURCE_KEYS = Object.freeze([
  'assetCount', 'filename', 'importedAt', 'sha256', 'source', 'version'
]);
const ASSET_TABLE_ELIGIBILITY = /^asset-table:([a-f0-9]{64})$/u;
const MAX_ASSET_TABLE_SOURCE_BYTES = 128 * 1024 * 1024;

const assetTableSourceBinding = (value) => {
  if (!isObject(value)
    || Object.keys(value).sort().join('\0') !== [...ASSET_TABLE_SOURCE_KEYS].sort().join('\0')
    || value.version !== 1
    || value.source !== 'selected-asset-workbook'
    || !cleanText(value.filename)
    || !/^[a-f0-9]{64}$/u.test(value.sha256 ?? '')
    || !Number.isFinite(Date.parse(value.importedAt ?? ''))
    || !Number.isInteger(value.assetCount)
    || value.assetCount < 1
    || value.assetCount > 50_000) {
    throw new Error('所选资产表来源绑定无效，请重新根据资产表建立批量队列');
  }
  return Object.freeze({ ...value });
};

const assertAssetTableSheetOrder = (sheetOrder) => {
  if (!sameSheetOrder(sheetOrder)) {
    throw new Error('资产表出图类别顺序无效');
  }
};

export const assetTableQueueSourceFromDocument = (value, sheetOrder = EXTERNAL_ASSET_SHEET_ORDER) => {
  assertAssetTableSheetOrder(sheetOrder);
  if (!isObject(value) || value.version !== 1 || !isObject(value.document)) {
    throw new Error('所选资产表队列输入无效');
  }
  const binding = assetTableSourceBinding(value.binding);
  const bySheet = formalAssetsDocumentBySheet(value.document);
  if (value.document.assets.length !== binding.assetCount
    || value.document.assets.some(({ productionNotes }) => !cleanText(productionNotes))) {
    throw new Error('所选资产表的资产数量或制作说明无效');
  }
  return Object.freeze({
    sha256: binding.sha256,
    eligibilityFingerprint: `asset-table:${binding.sha256}`,
    assetRegistration: null,
    assetTableSource: binding,
    recordsBySheet: new Map(sheetOrder.map((sheetName) => [
      sheetName,
      bySheet.get(sheetName).map((record) => ({ ...record }))
    ]))
  });
};

export const readAssetTableQueueSourceFile = async (
  target,
  sheetOrder = EXTERNAL_ASSET_SHEET_ORDER
) => {
  if (typeof target !== 'string' || !target) throw new Error('缺少所选资产表队列输入文件');
  const info = await fs.lstat(target);
  if (!info.isFile() || info.isSymbolicLink() || info.size < 1
    || info.size > MAX_ASSET_TABLE_SOURCE_BYTES) {
    throw new Error('所选资产表队列输入文件不是安全的有界普通文件');
  }
  const raw = await fs.readFile(target, 'utf8');
  let value;
  try {
    value = JSON.parse(raw.replace(/^\uFEFF/u, ''));
  } catch (cause) {
    throw new Error('所选资产表队列输入文件不是有效 JSON', { cause });
  }
  return assetTableQueueSourceFromDocument(value, sheetOrder);
};

export const assetTableQueueSourceFromQueue = (
  queue,
  sheetOrder = EXTERNAL_ASSET_SHEET_ORDER
) => {
  assertAssetTableSheetOrder(sheetOrder);
  if (!isObject(queue) || !Array.isArray(queue.items)) {
    throw new Error('上一版资产表批量队列无效');
  }
  const binding = assetTableSourceBinding(queue.assetTableSource);
  const match = ASSET_TABLE_ELIGIBILITY.exec(cleanText(queue.eligibilityFingerprint));
  if (!match || match[1] !== binding.sha256 || queue.items.length !== binding.assetCount) {
    throw new Error('上一版资产表批量队列的来源绑定不一致');
  }
  const recordsBySheet = new Map(sheetOrder.map((sheetName) => [sheetName, []]));
  const keys = new Set();
  for (const item of queue.items) {
    const sheetName = cleanText(item?.sheetName);
    const assetId = cleanText(item?.assetId);
    const assetName = cleanText(item?.assetName);
    const productionNotes = cleanText(item?.productionNotes);
    const key = `${sheetName}:${assetId}`;
    if (!recordsBySheet.has(sheetName) || !assetId || !assetName || !productionNotes
      || cleanText(item?.key) !== key || keys.has(key)) {
      throw new Error('上一版资产表批量队列含无效或重复资产');
    }
    keys.add(key);
    recordsBySheet.get(sheetName).push({
      assetId,
      assetName,
      productionNotes,
      rowNumber: Number.isInteger(item.rowNumber) && item.rowNumber >= 2 ? item.rowNumber : 2
    });
  }
  return Object.freeze({
    sha256: binding.sha256,
    eligibilityFingerprint: queue.eligibilityFingerprint,
    assetRegistration: null,
    assetTableSource: binding,
    recordsBySheet
  });
};

const validExternalAssetRegistrationBinding = (value) => isObject(value)
  && value.version === 1
  && value.source === 'external-workbook'
  && typeof value.filename === 'string'
  && Boolean(value.filename.trim())
  && /^[a-f0-9]{64}$/u.test(value.sha256 ?? '')
  && Number.isFinite(Date.parse(value.registeredAt ?? ''))
  && Number.isInteger(value.assetCount)
  && value.assetCount >= 1
  && value.assetCount <= 50_000;

export const externalAssetRegistrationBinding = (registration, sheetOrder = EXTERNAL_ASSET_SHEET_ORDER) => {
  if (!sameSheetOrder(sheetOrder)
    || !validExternalAssetRegistrationBinding(registration)) {
    throw new Error('外部资产表注册数据无效，请重新注册 Excel 资产表');
  }
  return Object.freeze({
    version: registration.version,
    source: registration.source,
    filename: registration.filename,
    sha256: registration.sha256,
    registeredAt: registration.registeredAt,
    assetCount: registration.assetCount
  });
};

export const externalAssetRegistrationBindingFromQueue = (
  queue,
  sheetOrder = EXTERNAL_ASSET_SHEET_ORDER
) => {
  if (!queue || !Object.hasOwn(queue, 'assetRegistration')) return null;
  if (Object.hasOwn(queue.assetRegistration, 'assets')
    && !validateExternalAssetRegistration(queue.assetRegistration, { sheetOrder })) {
    throw new Error('外部资产表注册数据无效，请重新注册 Excel 资产表');
  }
  return externalAssetRegistrationBinding(queue.assetRegistration, sheetOrder);
};

export const readCurrentFormalAssetRecords = async (cacheDir, sheetOrder) => {
  if (!Array.isArray(sheetOrder)
    || new Set(sheetOrder).size !== sheetOrder.length
    || sheetOrder.some((sheetName) => !EXTERNAL_ASSET_SHEET_ORDER.includes(sheetName))) {
    throw new Error('正式资产类别顺序无效');
  }
  const storage = screenplayStoragePaths(cacheDir);
  const { current, assetRegistration } = await withRecoveredPipelineTransactionSnapshot(
    cacheDir,
    async () => {
      const [formalAssets, rawRegistration] = await Promise.all([
        readCurrentFormalAssetsFile(storage.formalAssets, { optional: false }),
        readJsonFile(storage.externalAssetRegistration, {
          fallback: null,
          label: '外部资产表注册',
        }),
      ]);
      return {
        current: formalAssets,
        assetRegistration: rawRegistration === null
          ? null
          : externalAssetRegistrationBinding(rawRegistration, sheetOrder),
      };
    }
  );
  if (current.document.assets.some(({ productionNotes }) => (
    typeof productionNotes !== 'string' || !productionNotes.trim()
  ))) {
    throw new Error('当前正式资产的制作说明尚未全部完成，不能建立出图队列');
  }
  const bySheet = formalAssetsDocumentBySheet(current.document);
  return Object.freeze({
    sha256: current.sha256,
    assetRegistration,
    recordsBySheet: new Map(sheetOrder.map((sheetName) => [
      sheetName,
      bySheet.get(sheetName).map((record) => ({ ...record }))
    ]))
  });
};

export const readOrderedAssetRecords = async (cacheDir, sheetOrder) => {
  return (await readCurrentFormalAssetRecords(cacheDir, sheetOrder)).recordsBySheet;
};
