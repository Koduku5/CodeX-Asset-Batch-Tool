import path from "node:path";
import os from "node:os";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { loadArtifactTool } from "../lib/load_artifact_tool.mjs";
import { parseExternalAssetWorkbook, EXTERNAL_ASSET_WORKBOOK_LAYOUT } from "../lib/workbook/external-asset-registration.mjs";

const { Workbook, SpreadsheetFile } = await loadArtifactTool();
if (!Workbook || !SpreadsheetFile) throw new Error('Spreadsheet runtime is incomplete.');
const workbook = Workbook.create();
for (const {sheetName, headers} of EXTERNAL_ASSET_WORKBOOK_LAYOUT) {
  const sheet = workbook.worksheets.add(sheetName);
  sheet.getRange(`A1:${String.fromCharCode(64+headers.length)}1`).values = [[...headers]];
}
workbook.worksheets.getItem("角色").getRange("A2:C2").values = [[
  "CHAR-001-EP1", "发行环境冒烟角色", "验证外部资产表解析运行时",
]];
const smoke = await SpreadsheetFile.exportXlsx(workbook);
if (!smoke?.data?.byteLength) throw new Error("Spreadsheet export is empty.");

const smokeRoot = await mkdtemp(path.join(os.tmpdir(), "ka-external-asset-smoke-"));
try {
  const smokePath = path.join(smokeRoot, "external-assets.xlsx");
  await writeFile(smokePath, smoke.data);
  const registration = await parseExternalAssetWorkbook({
    filePath: smokePath,
    filename: "external-assets.xlsx",
    registeredAt: "2026-01-01T00:00:00.000Z",
  });
  if (registration.assetCount !== 1 || registration.assets?.角色?.[0]?.assetId !== "CHAR-001-EP1") {
    throw new Error("外部资产表发行环境解析冒烟结果无效");
  }
} finally {
  await rm(smokeRoot, { recursive: true, force: true });
}

console.log("artifact-tool=ok external-registration=ok");
