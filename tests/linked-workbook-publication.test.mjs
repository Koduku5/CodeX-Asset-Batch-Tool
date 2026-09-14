import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, mkdir, copyFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLinkedWorkbenchFixture } from './fixtures/linked-workbench.mjs';
import { createProductionWorkbenchOperations } from '../src/server/production-workbench-operations.mjs';
import { readProductionWorkbench } from '../src/server/production-workbench-service.mjs';
import { parseExternalAssetWorkbook, validateExternalAssetRegistration } from '../engine/scripts/lib/workbook/external-asset-registration.mjs';
import { readCurrentFormalAssets } from '../src/server/screenplay-pipeline/current-formal-assets.mjs';
import { loadArtifactTool } from '../engine/scripts/lib/load_artifact_tool.mjs';
import { createExternalAssetRegistrationService } from '../src/server/external-asset-registration-service.mjs';
import { Readable } from 'node:stream';

test('linked directory locks and reimports actual XLSX using the approved headers without source locations or technical columns', { timeout: 90000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ka-linked-workbook-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const f = await createLinkedWorkbenchFixture(root), projectId = f.project.projectId;
  const ops = createProductionWorkbenchOperations({ workspace: f.workspace, supervisor: f.supervisor, delivery: f.delivery });
  let data = await readProductionWorkbench(f.project);
  assert.equal(data.analysisReady, true);
  assert.equal(data.production.canGenerate, true);
  await ops.generate({ projectId, operationId: 'generate-explicit', expectedRevision: data.production.revision });
  await ops.wait(projectId);
  data = await readProductionWorkbench(f.project);
  assert.equal(data.production.progress.completed, 3, JSON.stringify(data.production.assetsByKey));
  assert.deepEqual(f.calls.slice(-3), ['world', 'note', 'note']);
  data = await ops.saveWorld({ projectId, operationId: 'world-manual', expectedRevision: data.production.revision,
    genre: '古装', text: '大厅是林安会见来客的地方。' });
  data = await ops.saveAsset({ projectId, operationId: 'note-manual', expectedRevision: data.production.revision,
    assetKey: data.assets[0].key, text: '人工核定：蓝色长衫，保持原文轮廓，不添加装饰。' });
  assert.equal(data.production.lock.canLock, true);
  const before = structuredClone(data.assets[0]), phases = [...f.calls];
  const request = { projectId, operationId: 'lock-current', expectedRevision: data.production.revision };
  const interrupted = createProductionWorkbenchOperations({ workspace: f.workspace, supervisor: f.supervisor, delivery: f.delivery,
    publicationOptions: { maybeFault: point => { if (point === 'after_workbook_rendered') throw new Error('rendered before crash'); } } });
  await assert.rejects(interrupted.lock(request), /rendered before crash/);
  assert.equal(await readCurrentFormalAssets(f.project.projectRoot), null);
  data = await ops.lock(request);
  assert.equal(data.production.lock.state, 'published');
  assert.deepEqual(f.calls, phases, 'lock does not invoke global scoring, review or image generation');
  const formal = await readCurrentFormalAssets(f.project.projectRoot);
  assert.equal(formal.document.assets[0].assetName, '林安【蓝色长衫】');
  const parsed = await parseExternalAssetWorkbook({ filePath: data.production.lock.result.workbookPath, filename: '往返.xlsx' });
  assert.equal(validateExternalAssetRegistration(parsed), true);
  const row = parsed.assets.角色[0];
  assert.equal(row.assetId, formal.document.assets[0].assetId);
  assert.equal(row.assetName, before.assetName);
  assert.equal(row.scriptSetting, before.visualDescription);
  assert.equal(row.productionNotes, before.productionNotes);
  assert.equal(row.importance.level, before.importance.level);
  assert.equal(row.roleIdentity, "曾为守城校尉");
  assert.equal(row.importance.source, 'external');
  assert.deepEqual(row.importance.evidenceLocations, []);
  assert.equal(formal.document.assets[0].importance.source, 'program', 'provenance remains in project records');
  assert.equal(parsed.identityRows[0].subjectSourceId, null);
  assert.equal(parsed.identityRows[0].formName, '蓝色长衫');
  assert.equal((await ops.lock(request)).production.lock.result.workbookSha256, data.production.lock.result.workbookSha256);
  const { FileBlob, SpreadsheetFile } = await loadArtifactTool();
  const workbook = await SpreadsheetFile.importXlsx(await FileBlob.load(data.production.lock.result.workbookPath));
  const sheet = workbook.worksheets.getItem('角色'), rows = sheet.getUsedRange(true).values;
  assert.deepEqual(rows[0], ['资产ID', '资产名称', '角色身份', '制作说明', '剧本设定', '资产重要性']);
  sheet.getRange('F2').values = [['一般']];
  const edited = join(root, 'edited.xlsx');
  await (await SpreadsheetFile.exportXlsx(workbook)).save(edited);
  const manual = await parseExternalAssetWorkbook({ filePath: edited, filename: '人工.xlsx' });
  assert.equal(manual.assets.角色[0].importance.source, 'external');
  assert.equal(manual.assets.角色[0].importance.level, 'general');
  if (process.env.KA_LINKED_WORKBOOK_EVIDENCE) {
    const target = process.env.KA_LINKED_WORKBOOK_EVIDENCE;
    await mkdir(target, { recursive: true });
    await copyFile(data.production.lock.result.workbookPath, join(target, 'linked-reviewed.xlsx'));
    await writeFile(join(target, 'roundtrip.json'), JSON.stringify(parsed, null, 2));
    const original = await SpreadsheetFile.importXlsx(await FileBlob.load(data.production.lock.result.workbookPath));
    original.recalculate();
    const preview = await original.render({ sheetName: '角色', range: 'A1:H2', scale: 1, format: 'png' });
    await writeFile(join(target, 'characters.png'), new Uint8Array(await preview.arrayBuffer()));
  }
  assert.ok((await readFile(data.production.lock.result.workbookPath)).length > 1000);
  const externalProject = await f.workspace.createProject('外部表独立往返');
  const externalProjectId = externalProject.projectId;
  const importer = createExternalAssetRegistrationService({ resolveProjectRoot: async () => externalProject.projectRoot,
    materializeProjectRuntime: async () => {} });
  await importer.registerWorkbook({ projectId: externalProjectId, filename: '再次导入.xlsx',
    stream: Readable.from([await readFile(data.production.lock.result.workbookPath)]) });
  data = await readProductionWorkbench(externalProject);
  assert.equal(data.sourceKind, 'external');
  assert.equal(data.assets[0].assetId, row.assetId);
  assert.equal(data.assets[0].productionNotes, row.productionNotes);
  assert.deepEqual(data.assets[0].importance, row.importance);
  data = await ops.saveAsset({ projectId: externalProjectId, operationId: 'external-edit', expectedRevision: data.production.revision,
    assetKey: data.assets[0].key, text: '再次导入后的人工说明' });
  data = await ops.lock({ projectId: externalProjectId, operationId: 'external-lock', expectedRevision: data.production.revision });
  assert.equal(data.assets[0].productionNotes, '再次导入后的人工说明');
  assert.equal(data.assets[0].assetId, row.assetId);
});
