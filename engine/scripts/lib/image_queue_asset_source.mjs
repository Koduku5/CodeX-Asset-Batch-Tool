import { lstat, readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";

import { isObject } from "./pipeline_runtime.mjs";
import { currentScreenplayStoragePaths } from "./project-storage-layout.mjs";
import {
  withRecoveredPipelineTransactionSnapshot
} from "./pipeline-runtime/transaction-protocol.mjs";
import { MAX_IMAGE_QUEUE_BYTES } from "./image_queue_limits.mjs";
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
  const current = await withRecoveredPipelineTransactionSnapshot(
    cacheDir,
    () => readCurrentFormalAssetsFile(
      currentScreenplayStoragePaths(cacheDir).formalAssets,
      { optional: false }
    )
  );
  const bySheet = formalAssetsDocumentBySheet(current.document);
  return Object.freeze({
    sha256: current.sha256,
    recordsBySheet: new Map(sheetOrder.map((sheetName) => [
      sheetName,
      bySheet.get(sheetName).map((record) => ({ ...record }))
    ]))
  });
};

export const readExplicitAssetTableRegistration = async (target, sheetOrder) => {
  if (typeof target !== 'string' || !isAbsolute(target) || !sameSheetOrder(sheetOrder)) {
    throw new Error('显式资产表临时数据路径无效');
  }
  const info = await lstat(target);
  if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > MAX_IMAGE_QUEUE_BYTES) {
    throw new Error('显式资产表临时数据不是安全的有界普通文件');
  }
  let registration;
  try {
    registration = JSON.parse((await readFile(target)).toString('utf8').replace(/^\uFEFF/u, ''));
  } catch (cause) {
    throw new Error('显式资产表临时数据不是有效 JSON', { cause });
  }
  if (!validateExternalAssetRegistration(registration, { sheetOrder })) {
    throw new Error('显式资产表临时数据不符合资产表合同');
  }
  return registration;
};

/** Reuses only the already-built JSON queue; it never reopens the source workbook. */
export const externalAssetRecordsFromBuiltQueue = (
  queue,
  sheetOrder = EXTERNAL_ASSET_SHEET_ORDER
) => {
  const binding = externalAssetRegistrationBindingFromQueue(queue, sheetOrder);
  if (binding === null || queue.registrationPendingBuild === true
    || ![4, 5].includes(queue.version) || queue.operation !== undefined
    || queue.eligibilityFingerprint !== `external:${binding.sha256}`
    || typeof queue.builtAt !== 'string' || !Number.isFinite(Date.parse(queue.builtAt))
    || !Array.isArray(queue.items) || queue.items.length !== binding.assetCount) {
    return null;
  }
  const recordsBySheet = new Map(sheetOrder.map((sheetName) => [sheetName, []]));
  for (const [index, item] of queue.items.entries()) {
    const sheetName = typeof item?.sheetName === 'string' ? item.sheetName : '';
    if (!recordsBySheet.has(sheetName)) return null;
    recordsBySheet.get(sheetName).push({
      assetId: item.assetId,
      assetName: item.assetName,
      productionNotes: item.productionNotes,
      rowNumber: index + 2
    });
  }
  return Object.freeze({ binding, recordsBySheet });
};

export const readOrderedAssetRecords = async (cacheDir, sheetOrder, { externalRegistration = null } = {}) => {
  if (externalRegistration) {
    if (JSON.stringify(sheetOrder) !== JSON.stringify(EXTERNAL_ASSET_SHEET_ORDER)
      || !validateExternalAssetRegistration(externalRegistration, { sheetOrder })) {
      throw new Error('外部资产表注册数据无效，请重新注册 Excel 资产表');
    }
    return new Map(sheetOrder.map((sheetName) => [
      sheetName,
      externalRegistration.assets[sheetName].map((record) => ({ ...record }))
    ]));
  }
  return (await readCurrentFormalAssetRecords(cacheDir, sheetOrder)).recordsBySheet;
};
