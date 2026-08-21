import path from "node:path";

import { cleanText, isObject, readJsonFile } from "./pipeline_runtime.mjs";
import { screenplayStoragePaths } from "./project-storage-layout.mjs";
import {
  EXTERNAL_ASSET_SHEET_ORDER,
  validateExternalAssetRegistration
} from "./workbook/external-asset-registration.mjs";

const ASSET_RECORD_FILES = Object.freeze({
  角色: "角色记录.json",
  生物: "生物记录.json",
  群演: "群演记录.json",
  场景: "场景记录.json",
  道具: "道具记录.json",
});

export const sortAssetRecords = (records) => [...records].sort(
  (left, right) =>
    Number(left?.firstRequiredEpisode) - Number(right?.firstRequiredEpisode) ||
    Number(left?.firstRequiredOrder) - Number(right?.firstRequiredOrder) ||
    cleanText(left?.assetId).localeCompare(cleanText(right?.assetId), "zh-CN", { numeric: true }),
);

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

export const externalAssetRegistrationFromQueue = (queue, sheetOrder = EXTERNAL_ASSET_SHEET_ORDER) => {
  if (!queue || !Object.hasOwn(queue, 'assetRegistration')) return null;
  externalAssetRegistrationBinding(queue.assetRegistration, sheetOrder);
  if (!Object.hasOwn(queue.assetRegistration, 'assets')) {
    throw new Error('外部资产表注册数据未加载');
  }
  return queue.assetRegistration;
};

export const readExternalAssetRegistration = async (
  cacheDir,
  queue,
  sheetOrder = EXTERNAL_ASSET_SHEET_ORDER
) => {
  const binding = externalAssetRegistrationBindingFromQueue(queue, sheetOrder);
  if (!binding) return null;
  if (Object.hasOwn(queue.assetRegistration, 'assets')) return queue.assetRegistration;
  const registration = await readJsonFile(
    screenplayStoragePaths(cacheDir).externalAssetRegistration,
    { fallback: null, label: '外部资产表注册数据' }
  );
  if (!validateExternalAssetRegistration(registration, { sheetOrder })) {
    throw new Error('外部资产表注册数据无效或不存在，请重新注册 Excel 资产表');
  }
  const storedBinding = externalAssetRegistrationBinding(registration, sheetOrder);
  if (Object.keys(binding).some((key) => binding[key] !== storedBinding[key])) {
    throw new Error('外部资产表注册数据与出图队列绑定不一致，请重新注册 Excel 资产表');
  }
  return registration;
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
  const registryDir = screenplayStoragePaths(cacheDir).cumulativeRecords;
  return new Map(
    await Promise.all(sheetOrder.map(async (sheetName) => {
    const filename = ASSET_RECORD_FILES[sheetName];
    if (!filename) throw new Error(`未知资产类别：${sheetName}`);
    const records = await readJsonFile(path.join(registryDir, filename), {
      label: `${sheetName}累计记录`,
    });
    if (!Array.isArray(records)) throw new Error(`${sheetName}累计记录必须是数组`);
    for (const [index, record] of records.entries()) {
      if (
        !isObject(record) ||
        !Number.isInteger(record.firstRequiredEpisode) ||
        record.firstRequiredEpisode < 1 ||
        record.firstRequiredEpisode > 10_000 ||
        !Number.isInteger(record.firstRequiredOrder) ||
        record.firstRequiredOrder < 1 ||
        record.firstRequiredOrder > 10_000
      ) {
        throw new Error(
          `${sheetName}累计记录第 ${index + 1} 项 firstRequiredEpisode/firstRequiredOrder 必须是 1–10000 的整数`,
        );
      }
    }
    return [sheetName, sortAssetRecords(records)];
    })),
  );
};
