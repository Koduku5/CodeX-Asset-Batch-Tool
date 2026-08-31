import { isObject } from "./pipeline_runtime.mjs";
import { currentScreenplayStoragePaths } from "./project-storage-layout.mjs";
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

export const readOrderedAssetRecords = async (cacheDir, sheetOrder) => {
  return (await readCurrentFormalAssetRecords(cacheDir, sheetOrder)).recordsBySheet;
};
