import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { createWorkbenchFixture } from './fixtures/production-workbench.mjs';
import { createProductionWorkbenchOperations } from '../src/server/production-workbench-operations.mjs';
import { readProductionWorkbench } from '../src/server/production-workbench-service.mjs';
import { initialProductionContent, noteBinding, readProductionContent, writeProductionContent } from '../src/server/production-workbench-storage.mjs';
import { readCurrentFormalAssets } from '../src/server/screenplay-pipeline/current-formal-assets.mjs';
import { IdentitySealStore } from '../src/server/screenplay-pipeline/identity-seal-store.mjs';
import { createExternalAssetRegistrationService } from '../src/server/external-asset-registration-service.mjs';
import { loadArtifactTool } from '../engine/scripts/lib/load_artifact_tool.mjs';
import { assertProductionPublicationReady } from '../engine/scripts/lib/production-publication-guard.mjs';
import { currentScreenplayStoragePaths, projectOwnerPath } from '../engine/scripts/lib/project-storage-layout.mjs';
import { publishReviewedProduction } from '../src/server/production-workbench-publication.mjs';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'ka-reviewed-publication-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const f = await createWorkbenchFixture(root);
  await f.supervisor.startReview({ projectId: f.project.projectId });
  let data = await readProductionWorkbench(f.project);
  const state = initialProductionContent(data);
  state.world = { genre: '悬疑', text: '人工最终世界观：银线验证身份，全文保留。' };
  for (const asset of data.assets.filter((a) => !a.isReuse)) state.notes[asset.key] = {
    ...noteBinding(asset), text: `${asset.assetName}：人工核定最终正文`, manual: true };
  await writeProductionContent(f.project.projectRoot, state);
  const read = () => readProductionWorkbench(f.project);
  const makeOperations = (publicationOptions = {}) => createProductionWorkbenchOperations({ workspace: f.workspace,
    supervisor: f.supervisor, delivery: {}, publicationOptions });
  return { ...f, read, makeOperations, storage: currentScreenplayStoragePaths(projectOwnerPath(f.project.projectRoot, 'screenplay')) };
}

test('workbook publication preserves agent/manual default assessments and manual clearing before legacy fallback', async t => {
  const f = await fixture(t), snapshot = await f.read();
  const cases = [
    ...['agent', 'manual'].flatMap(source => [['default', '是'], ['non_default', '否'], ['undetermined', '']]
      .map(([status, marker]) => ({ assessment: { status, source, reason: `${source}:${status}`, evidenceIds: [] },
        legacy: status !== 'default', marker, reason: `${source}:${status}` }))),
    ...[[true, '是'], [false, '否'], [undefined, '']].map(([legacy, marker]) => ({ legacy, marker, reason: '人工核对的实体与造型归属' }))
  ];
  for (const item of cases) {
    const input = structuredClone(snapshot), asset = input.assets.find(asset => !asset.isReuse);
    if (item.assessment) asset.defaultAssessment = item.assessment; else delete asset.defaultAssessment;
    if (item.legacy === undefined) delete asset.identity.isDefault; else asset.identity.isDefault = item.legacy;
    const stop = new Error('publication cells inspected before workbook commit');
    let inspected = false;
    await assert.rejects(publishReviewedProduction({ project: f.project, workspace: f.workspace,
      snapshot: input, operationId: 'inspect-default-publication', renderWorkbook: async ({ document, identity }) => {
        const record = document.assets.find(row => row.assetName === asset.assetName);
        assert.deepEqual(identity.cells.get(record.assetId).slice(2), [item.marker, asset.entityId, item.reason]);
        inspected = true; throw stop;
      } }), error => error === stop);
    assert.equal(inspected, true);
  }
  assert.equal(await readCurrentFormalAssets(f.project.projectRoot), null, 'inspection never publishes a partial workbook');
});

test('final lock publishes actual reviewed Excel, formal IDs and evidence once; later edits wait for the next lock', async (t) => {
  const f = await fixture(t), projectId = f.project.projectId;
  let data = await f.read();
  assert.equal(data.production.lock.canLock, true);
  const before = structuredClone(data.assets);
  const request = { projectId, operationId: 'lock-final', expectedRevision: data.production.revision };
  const operations = f.makeOperations();
  data = await operations.lock(request);
  assert.equal(data.production.lock.state, 'published');
  assert.equal(data.production.lock.canLock, false);
  const formal = await readCurrentFormalAssets(f.project.projectRoot);
  const seal = await new IdentitySealStore(f.project.projectRoot).readCurrent();
  assert.deepEqual(formal.document.assets.map((a) => a.assetId), seal.assets.map((a) => a.assetId));
  assert.equal(data.production.lock.result.formalAssetsSha256, formal.sha256);
  const { FileBlob, SpreadsheetFile } = await loadArtifactTool();
  const workbook = await SpreadsheetFile.importXlsx(await FileBlob.load(data.production.lock.result.workbookPath));
  const rows = workbook.worksheets.getItem('角色').getUsedRange(true).values.slice(1);
  assert.deepEqual(rows.map((r) => r.slice(0, 3)), formal.document.assets.map((a) => [a.assetId, a.assetName, a.productionNotes]));
  assert.equal(workbook.worksheets.getItem('剧本解析').getRange('B3').values[0][0], '人工最终世界观：银线验证身份，全文保留。');
  const occurrence = JSON.parse(await readFile(f.storage.occurrenceFacts, 'utf8'));
  assert.ok(JSON.stringify(occurrence).includes(formal.document.assets[0].assetId));
  assert.equal(before.find((a) => a.isReuse).productionNotes, data.assets.find((a) => a.isReuse).productionNotes);
  const library = await f.library.read(f.project.seriesAssets.seriesId);
  for (const asset of formal.document.assets) {
    const visual = library.visuals.find((v) => v.sourceProjectId === projectId && v.sourceAssetId === asset.assetId);
    if (visual) assert.equal(visual.productionNotes, asset.productionNotes, 'new visuals publish the reviewed prose for later seasons');
  }
  assert.equal((await f.makeOperations().lock(request)).production.lock.result.workbookSha256, data.production.lock.result.workbookSha256);
  assert.equal(f.calls.world, 0, 'final lock never invokes an Agent or starts image generation');

  const target = data.assets.find((a) => !a.isReuse);
  data = await operations.saveAsset({ projectId, operationId: 'edit-next', expectedRevision: data.production.revision,
    assetKey: target.key, text: '下一批使用的新说明；旧图片及已准备输入不动。' });
  assert.equal(data.production.lock.state, 'idle');
  assert.equal((await readCurrentFormalAssets(f.project.projectRoot)).sha256, formal.sha256);
  await assert.rejects(operations.lock(request), { code: 'PRODUCTION_PUBLICATION_SUPERSEDED' });
  data = await operations.lock({ projectId, operationId: 'lock-next', expectedRevision: data.production.revision });
  assert.equal(data.production.lock.state, 'published');
  assert.notEqual(data.production.lock.result.formalAssetsSha256, formal.sha256);
  assert.deepEqual((await new IdentitySealStore(f.project.projectRoot).readCurrent()).assets, seal.assets);
});

test('failed render and response loss preserve a recoverable operation; new consumers are blocked until its exact retry completes', async (t) => {
  const f = await fixture(t), projectId = f.project.projectId;
  let stage = 'after_workbook_rendered';
  const operations = f.makeOperations({ maybeFault: (point) => { if (point === stage) throw new Error(`simulated ${point}`); } });
  let data = await f.read();
  const request = { projectId, operationId: 'retry-lock', expectedRevision: data.production.revision };
  await assert.rejects(operations.lock(request), /simulated/);
  assert.equal(await readCurrentFormalAssets(f.project.projectRoot), null);
  assert.equal((await f.library.read(f.project.seriesAssets.seriesId)).visuals.filter((v) => v.sourceProjectId === projectId).length, 0,
    'failed local publication never exposes incomplete new visuals to another season');
  data = await f.read();
  assert.equal(data.production.lock.state, 'failed');
  assert.equal(data.production.lock.canLock, true);
  assert.equal(data.production.world.canEdit, false);
  assert.equal(data.production.lock.retryExpectedRevision, request.expectedRevision);
  await assert.rejects(assertProductionPublicationReady(f.project.projectRoot), { code: 'PRODUCTION_PUBLICATION_PENDING' });
  const rollback = f.makeOperations({ transactionOptions: { onEvent: (point, { index }) => {
    if (point === 'target-applied' && index === 2) throw new Error('simulated Excel commit interruption');
  } } });
  await assert.rejects(rollback.lock(request), /Excel commit interruption/);
  assert.equal(await readCurrentFormalAssets(f.project.projectRoot), null, 'failed cross-folder byte transaction restores the original catalog');
  await assert.rejects(readFile(join(f.project.projectRoot, '输出', '剧本资产制表.xlsx')), { code: 'ENOENT' });
  stage = 'after_publication_commit';
  await assert.rejects(operations.lock(request), /simulated/);
  const committed = await readCurrentFormalAssets(f.project.projectRoot);
  assert.ok(committed);
  stage = null;
  data = await f.makeOperations().lock(request);
  assert.equal(data.production.lock.state, 'published');
  assert.equal(data.production.lock.result.formalAssetsSha256, committed.sha256);
  await assertProductionPublicationReady(f.project.projectRoot);
  assert.equal((await f.makeOperations().lock(request)).production.lock.state, 'published');
});

test('external workbook authority retains imported IDs and manual prose through lock and reopen', async (t) => {
  const f = await fixture(t), projectId = f.project.projectId;
  let registeredAt = '2026-09-08T00:00:00.000Z';
  const registration = createExternalAssetRegistrationService({ resolveProjectRoot: async () => f.project.projectRoot,
    materializeProjectRuntime: async () => {}, parseWorkbook: async () => ({ version: 1, source: 'external-workbook',
      filename: '外部.xlsx', sha256: 'a'.repeat(64), registeredAt, assetCount: 1,
      assets: { 角色: [{ assetId: 'CHAR-031-EP30-S01', assetName: '外部人工表造型', productionNotes: '外部表手工完整说明', rowNumber: 2 }],
        生物: [], 群演: [], 场景: [], 道具: [] } }) });
  // Use the same genuine importer fixture contract as its route tests.
  await registration.registerWorkbook({ projectId, filename: '外部.xlsx', stream: Readable.from([Buffer.from('fixture-upload')]) });
  let data = await f.read();
  assert.equal(data.sourceKind, 'external');
  assert.equal(data.production.lock.state, 'idle');
  assert.deepEqual(data.assets[0].scriptEvidence, []);
  await assert.rejects(assertProductionPublicationReady(f.project.projectRoot, { requireExternalReview: true }), { code: 'PRODUCTION_REVIEW_REQUIRED' });
  const operations = f.makeOperations();
  data = await operations.saveAsset({ projectId, operationId: 'external-edit', expectedRevision: data.production.revision,
    assetKey: data.assets[0].key, text: '核定外部说明，不能恢复旧剧本结果。' });
  data = await operations.lock({ projectId, operationId: 'external-lock', expectedRevision: data.production.revision });
  assert.equal(data.production.lock.state, 'published');
  await assertProductionPublicationReady(f.project.projectRoot, { requireExternalReview: true });
  assert.deepEqual(data.assets.map((a) => a.assetId), ['CHAR-031-EP30-S01']);
  assert.equal((await f.read()).assets[0].productionNotes, '核定外部说明，不能恢复旧剧本结果。');
  const bytes = await readFile(data.production.lock.result.workbookPath);
  assert.equal(hash(bytes), data.production.lock.result.workbookSha256);
  registeredAt = '2026-09-08T01:00:00.000Z';
  await registration.registerWorkbook({ projectId, filename: '外部.xlsx', stream: Readable.from([Buffer.from('fixture-upload')]) });
  assert.equal((await f.read()).production.lock.state, 'idle', 'a second import must be reviewed again');
  await assert.rejects(assertProductionPublicationReady(f.project.projectRoot, { requireExternalReview: true }), { code: 'PRODUCTION_REVIEW_REQUIRED' });
});
