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

export const externalAssetRegistrationFromQueue = (queue, sheetOrder) => {
  if (!queue || !Object.hasOwn(queue, 'assetRegistration')) return null;
  if (JSON.stringify(sheetOrder) !== JSON.stringify(EXTERNAL_ASSET_SHEET_ORDER)
    || !validateExternalAssetRegistration(queue.assetRegistration, { sheetOrder })) {
    throw new Error('外部资产表注册数据无效，请重新注册 Excel 资产表');
  }
  return queue.assetRegistration;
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
