import path from "node:path";

import { cleanText, isObject, readJsonFile } from "./pipeline_runtime.mjs";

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

export const readOrderedAssetRecords = async (cacheDir, sheetOrder) => new Map(
  await Promise.all(sheetOrder.map(async (sheetName) => {
    const filename = ASSET_RECORD_FILES[sheetName];
    if (!filename) throw new Error(`未知资产类别：${sheetName}`);
    const records = await readJsonFile(path.join(cacheDir, "累计记录", filename), {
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
