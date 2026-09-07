import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture, hash } from './gallery-product-fixture.mjs';
import { writeCurrentFormalAssets } from '../../src/server/screenplay-pipeline/current-formal-assets.mjs';
import { screenplayStoragePaths } from '../../engine/scripts/lib/project-storage-layout.mjs';
import { createExternalAssetRegistrationService } from '../../src/server/external-asset-registration-service.mjs';
import { validateExternalAssetWorkbookMatrices } from '../../engine/scripts/lib/workbook/external-asset-registration.mjs';
import { Readable } from 'node:stream';

export const prepareStyleFixture = async (t, series = false, external = false) => {
  const assets = ['校服', '礼服', '战损礼服'].map((name, index) => ({
    assetId: `CHAR-00${index + 1}-EP1`, category: 'characters', assetName: `小明（${name}）`,
    productionNotes: `人工确认的${name}外观`, scriptSetting: '剧本设定', appearanceCount: 1, sourceOrder: index + 1
  }));
  const f = await fixture(t, async (root) => {
    if (!external) return;
    const parsed = validateExternalAssetWorkbookMatrices({ sheets: ["角色", "生物", "群演", "场景", "道具"].map((name) => ({ name, rows: [["资产ID", "资产名称", "制作说明"], ...(name === "角色" ? assets.map((a) => [a.assetId, a.assetName, a.productionNotes]) : [])] })) });
    const registration = createExternalAssetRegistrationService({ resolveProjectRoot: async () => root, materializeProjectRuntime: async () => {}, parseWorkbook: async () => ({ version: 1, source: "external-workbook", filename: "资产.xlsx", sha256: hash("workbook"), registeredAt: new Date().toISOString(), ...parsed }) });
    await registration.registerWorkbook({ projectId: "p", filename: "资产.xlsx", stream: Readable.from(["workbook"]) });
  });
  if (!external) await writeCurrentFormalAssets(f.root, { expectedSha256: null, operationId: 'fixture', assets });
  const usagePath = join(f.root, `cache/screenplay/${series ? 'series-usage' : 'asset-identity-usage'}.json`);
  if (!external) await writeFile(usagePath, JSON.stringify({ version: 1,
    ...(series ? { settings: { seriesId: 'series-a', seasonNumber: 2 } } : {}),
    assets: assets.map((asset, index) => ({ ...asset, internalEntityId: 'xiaoming', internalAssetId: `style-${index}`,
      entityName: '小明', isDefault: index === 0, decision: 'new', reason: '校服是默认形态' })) }));
  const formalPath = screenplayStoragePaths(join(f.root, 'cache/screenplay')).formalAssets;
  const excelPath = join(f.root, '输出/资产图/已确认资产.xlsx');
  await writeFile(excelPath, 'existing workbook bytes');
  const protectedPaths = [formalPath, external ? screenplayStoragePaths(join(f.root, 'cache/screenplay')).externalAssetIdentity : usagePath, excelPath];
  const before = await Promise.all(protectedPaths.map((path) => readFile(path)));
  return { ...f, unchanged: async () => assert.deepEqual(await Promise.all(protectedPaths.map((path) => readFile(path))), before) };
};
