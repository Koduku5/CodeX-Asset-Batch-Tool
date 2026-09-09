import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import test from 'node:test';

import { createGalleryService } from '../src/server/gallery-service.mjs';
import { SeriesAssetLibrary } from '../src/server/series-assets.mjs';
import { createSeriesProductionService } from '../src/server/series-production-service.mjs';
import { writeCurrentFormalAssets } from '../src/server/screenplay-pipeline/current-formal-assets.mjs';
import { createExternalAssetRegistrationService } from '../src/server/external-asset-registration-service.mjs';
import { loadArtifactTool } from '../engine/scripts/lib/load_artifact_tool.mjs';
import { EXTERNAL_ASSET_WORKBOOK_LAYOUT } from '../engine/scripts/lib/workbook/external-asset-registration.mjs';
import { screenplayStoragePaths } from '../engine/scripts/lib/project-storage-layout.mjs';
import { lockExternalTestProduction } from './fixtures/lock-external-production.mjs';

const run = promisify(execFile);
const prepareQueue = async (projectRoot) => {
  const assetsRoot = join(projectRoot, 'assets/图片生成');
  await mkdir(assetsRoot, { recursive: true });
  for (const name of ['出图路由.json', '内置imagegen字段.json']) {
    await copyFile(resolve('engine/assets/图片生成', name), join(assetsRoot, name));
  }
  const templates = Object.fromEntries(['角色', '生物', '群演', '场景', '道具'].map((name) => [name, '本次固定模板']));
  await run(process.execPath, [resolve('engine/scripts/pipeline/build_image_queue.mjs'), projectRoot, '--api-prompts-env'], {
    windowsHide: true, env: { ...process.env,
      KA_API_PROMPT_TEMPLATES_B64: Buffer.from(JSON.stringify(templates)).toString('base64') }
  });
  return screenplayStoragePaths(join(projectRoot, 'cache/screenplay')).imageQueue;
};

const writeJson = async (target, value) => {
  await mkdir(join(target, '..'), { recursive: true });
  await writeFile(target, JSON.stringify(value));
};

test('series sync uses current internal production fields without requiring an Excel correction', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'series-production-authority-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const library = new SeriesAssetLibrary(root);
  const series = await library.create('生产资料边界');
  const project = { projectId: 's1', projectRoot: join(root, 'projects/s1'),
    seriesAssets: { enabled: true, seriesId: series.seriesId, seasonNumber: 1 } };
  const asset = { assetId: 'CHAR-001-EP1-S01', category: 'characters', assetName: '林舟（常服）',
    scriptSetting: '剧本已确认的常服', productionNotes: '内部已完成：黑色常服', sourceOrder: 1, appearanceCount: 1 };
  await mkdir(join(project.projectRoot, 'cache/screenplay'), { recursive: true });
  const published = await writeCurrentFormalAssets(project.projectRoot, { expectedSha256: null,
    operationId: 'publish-internal-production', assets: [asset] });
  const queuePath = await prepareQueue(project.projectRoot);
  const prepared = JSON.parse(await readFile(queuePath, 'utf8'));
  assert.equal(prepared.items[0].productionNotes, '内部已完成：黑色常服');
  assert.equal(prepared.items[0].prompt, '本次固定模板\n\n内部已完成：黑色常服');
  const old = { ...asset, assetName: '早期名称', productionNotes: '早期青色常服', scriptSetting: '早期描述' };
  const usagePath = join(project.projectRoot, 'cache/screenplay/series-usage.json');
  await writeJson(usagePath, { version: 1, settings: project.seriesAssets, sourceFingerprint: 'a'.repeat(64),
    assets: [{ ...old, internalEntityId: 'person', entityName: '林舟', internalAssetId: 'form', isDefault: true,
      decision: 'new', historicalEntityId: '', visualId: '', referenceVisualId: '' }], pending: [] });
  const cumulativePath = join(project.projectRoot, 'cache/screenplay/累计记录/角色记录.json');
  await writeJson(cumulativePath, [{ ...old, entityId: 'person', keyEvidence: ['原文证据'] }]);
  const before = await Promise.all([usagePath, cumulativePath, queuePath].map((p) => readFile(p)));
  const service = createSeriesProductionService({
    workspace: { workspaceRoot: root, getProject: async () => project },
    galleryService: createGalleryService({ resolveProjectRoot: async () => project.projectRoot })
  });
  await service.sync(project.projectId);
  const [visual] = (await library.read(series.seriesId)).visuals;
  assert.equal(visual.productionNotes, '内部已完成：黑色常服');
  assert.equal(visual.name, '林舟（常服）');
  assert.equal(visual.scriptSetting, '剧本已确认的常服');
  assert.equal((await service.read(project.projectId)).assets[0].assetName, '林舟（常服）');
  assert.deepEqual(await Promise.all([usagePath, cumulativePath, queuePath].map((p) => readFile(p))), before);
  const updated = await writeCurrentFormalAssets(project.projectRoot, { expectedSha256: published.sha256,
    operationId: 'update-current-production', assets: [{ ...asset, assetName: '林舟（新名称）',
      productionNotes: '下一批的白色常服', scriptSetting: '' }] });
  await service.sync(project.projectId);
  const [nextVisual] = (await library.read(series.seriesId)).visuals;
  assert.equal(nextVisual.name, '林舟（新名称）');
  assert.equal(nextVisual.scriptSetting, '');
  assert.equal(nextVisual.productionNotes, '下一批的白色常服');
  assert.deepEqual(await readFile(queuePath), before[2]);

  const { productionNotes, ...draft } = asset;
  await writeCurrentFormalAssets(project.projectRoot, { expectedSha256: updated.sha256,
    operationId: 'publish-incomplete-draft', assets: [draft] });
  await service.sync(project.projectId);
  assert.equal((await library.read(series.seriesId)).visuals[0].productionNotes, undefined);
  assert.deepEqual(await readFile(queuePath), before[2]);
});

test('real external workbook import feeds queue and series sync, with or without old cumulative records', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'series-import-authority-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const library = new SeriesAssetLibrary(root);
  const series = await library.create('外部表生产资料');
  const project = { projectId: 'external', projectRoot: join(root, 'projects/external'),
    seriesAssets: { enabled: true, seriesId: series.seriesId, seasonNumber: 1 } };
  await mkdir(join(project.projectRoot, 'cache/screenplay'), { recursive: true });
  const { Workbook, SpreadsheetFile } = await loadArtifactTool();
  const workbook = Workbook.create();
  for (const definition of EXTERNAL_ASSET_WORKBOOK_LAYOUT) {
    const sheet = workbook.worksheets.add(definition.sheetName);
    const end = String.fromCharCode(64 + definition.headers.length);
    sheet.getRange(`A1:${end}1`).values = [[...definition.headers]];
    if (definition.sheetName === '角色') sheet.getRange('A2:E2').values = [
      ['CHAR-001-EP1-S01', '林舟（修正版）', '人工确认：黑色常服', '', '保留的原文设定']
    ];
  }
  const xlsx = await SpreadsheetFile.exportXlsx(workbook);
  const imported = createExternalAssetRegistrationService({
    resolveProjectRoot: async () => project.projectRoot, materializeProjectRuntime: async () => {}
  });
  await imported.registerWorkbook({ projectId: project.projectId, filename: '修正版.xlsx',
    stream: Readable.from([Buffer.from(xlsx.data)]) });
  await lockExternalTestProduction(project, root);
  const queuePath = await prepareQueue(project.projectRoot);
  const queueBefore = await readFile(queuePath);
  const queue = JSON.parse(queueBefore);
  assert.equal(queue.items[0].assetName, '林舟（修正版）');
  assert.equal(queue.items[0].prompt, '本次固定模板\n\n人工确认：黑色常服');
  const asset = { assetId: 'CHAR-001-EP1-S01', assetName: '旧名称', category: 'characters',
    scriptSetting: '旧描述', productionNotes: '旧青色常服', internalEntityId: 'person', internalAssetId: 'form',
    decision: 'new', isDefault: true, historicalEntityId: '', visualId: '', referenceVisualId: '' };
  await writeJson(join(project.projectRoot, 'cache/screenplay/series-usage.json'), {
    version: 1, settings: project.seriesAssets, sourceFingerprint: 'b'.repeat(64), assets: [asset], pending: []
  });
  const service = createSeriesProductionService({ workspace: { workspaceRoot: root, getProject: async () => project },
    galleryService: createGalleryService({ resolveProjectRoot: async () => project.projectRoot }) });
  for (const withCumulative of [false, true]) {
    if (withCumulative) await writeJson(join(project.projectRoot, 'cache/screenplay/累计记录/角色记录.json'), [asset]);
    await service.sync(project.projectId);
    const [visual] = (await library.read(series.seriesId)).visuals;
    assert.equal(visual.name, '林舟（修正版）');
    assert.equal(visual.productionNotes, '人工确认：黑色常服');
    assert.equal(visual.scriptSetting, '保留的原文设定');
    assert.deepEqual(await readFile(queuePath), queueBefore);
  }
});
