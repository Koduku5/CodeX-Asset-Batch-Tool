import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { preflightSeasonMigration } from '../src/server/season-migration-preflight.mjs';
import { migrateSeasonProject } from '../src/server/season-migration.mjs';
import { createCurrentFormalAssetsDocument } from '../engine/scripts/lib/formal-assets-contract.mjs';
import { buildImportedIdentity, validateIdentityLedger } from '../src/server/asset-identity-ledger.mjs';

async function fixture(t) {
  const projectRoot = await mkdtemp(join(tmpdir(), 'season-convert-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const project = { projectRoot, projectId: 'conversion' };
  const put = async (path, value) => { const target = join(projectRoot, path); await mkdir(join(target, '..'), { recursive: true }); await writeFile(target, JSON.stringify(value)); };
  const read = async (path) => JSON.parse(await readFile(join(projectRoot, path), 'utf8'));
  const id = 'CHR-001-S00';
  const asset = { assetId: id, category: 'characters', assetName: '小明（校服）', scriptSetting: id,
    productionNotes: `人工黑色校服，保留文字 ${id}`, appearanceCount: 1, sourceOrder: 1 };
  const formal = createCurrentFormalAssetsDocument([asset]);
  const registration = { filename: '人工表.xlsx', sha256: 'a'.repeat(64), registeredAt: '2026-01-01T00:00:00.000Z',
    assets: { 角色: [{ ...asset, rowNumber: 2 }] }, identityRows: [{ assetId: id, category: '角色', sheetName: '角色', rowNumber: 2,
      subjectName: '小明', formName: '校服', reasons: [], originalHeaders: ['资产ID'], originalRow: [id], originalFormulas: [] }] };
  const identity = buildImportedIdentity({ projectId: project.projectId, registration, formal });
  await put('cache/screenplay/正式资产.json', formal);
  await put('cache/screenplay/导入身份.json', identity);
  await put('cache/screenplay/出图/配置/外部资产注册.json', registration);
  await put('cache/screenplay/出图/队列.json', { items: [{ key: `角色:${id}`, prompt: id }] });
  await put('cache/screenplay/出图/进度.json', { items: { [`角色:${id}`]: { status: 'completed' } } });
  await put('cache/screenplay/累计记录/资产编号沿革.json', { bindings: { internal: id }, revisions: [{ previousBindings: { internal: id } }] });
  // Layout v4 is selected by its marker; otherwise this isolated fixture uses
  // the project's pre-envelope paths, which remain supported by storage APIs.
  await put('cache/screenplay/出图队列.json', { items: [{ key: `角色:${id}`, prompt: id }] });
  await put('cache/screenplay/出图进度.json', { items: { [`角色:${id}`]: { status: 'completed' } } });
  return { project, put, read, identity, asset, registration, options: { ...project,
    settings: { enabled: true, seriesId: 'series-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', seasonNumber: 1 }, softwareScriptsRoot: resolve('engine/scripts') } };
}

test('conversion archives old execution, preserves source evidence and external stable identity, and resumes each phase', async (t) => {
  const f = await fixture(t);
  const plan = await preflightSeasonMigration(f.project, 1);
  const visited = new Set();
  for (const stop of ['prepared', 'archive-staged', 'archived', 'images', 'projections', 'workbooks']) {
    await assert.rejects(migrateSeasonProject({ ...f.options, migrationPlan: plan, checkpoint: async (phase) => {
      visited.add(phase); if (phase === stop) throw new Error(`interrupt:${phase}`);
    } }), new RegExp(`interrupt:${stop}`));
    assert.equal((await f.read('.ka/state/series/migration.json')).complete, false);
  }
  const result = await migrateSeasonProject({ ...f.options, migrationPlan: plan });
  assert.equal(result.assetCount, 1);
  const formal = await f.read('cache/screenplay/正式资产.json');
  const identity = await f.read('cache/screenplay/导入身份.json');
  const registration = await f.read('cache/screenplay/出图/配置/外部资产注册.json');
  assert.equal(formal.assets[0].assetId, 'CHR-001-S01');
  assert.equal(formal.assets[0].productionNotes, f.asset.productionNotes);
  assert.equal(formal.assets[0].scriptSetting, 'CHR-001-S00');
  assert.equal(identity.rows[0].entityId, f.identity.rows[0].entityId);
  assert.equal(identity.rows[0].galleryStyleId, f.identity.rows[0].galleryStyleId);
  assert.deepEqual(identity.rows[0].originalRow, ['CHR-001-S00']);
  assert.equal(registration.sha256, f.registration.sha256);
  validateIdentityLedger(identity, { projectId: f.project.projectId, formal, registration });
  const history = await f.read('cache/screenplay/累计记录/资产编号沿革.json');
  assert.equal(history.bindings.internal, 'CHR-001-S01');
  assert.equal(history.revisions[0].previousBindings.internal, 'CHR-001-S00');
  await assert.rejects(f.read('cache/screenplay/出图队列.json'), { code: 'ENOENT' });
  const archive = await f.read(`.ka/state/series/migration-archive/${plan.planHash}/cache/screenplay/出图进度.json`);
  assert.equal(archive.items['角色:CHR-001-S00'].status, 'completed');
  assert.equal((await migrateSeasonProject(f.options)).resumed, true);
});

test('a changed preview cannot partially convert current production', async (t) => {
  const f = await fixture(t); const plan = await preflightSeasonMigration(f.project, 1);
  await f.put('cache/screenplay/正式资产.json', createCurrentFormalAssetsDocument([{ ...f.asset, productionNotes: '新手改' }]));
  await assert.rejects(migrateSeasonProject({ ...f.options, migrationPlan: plan }), { code: 'SEASON_PLAN_CHANGED' });
  await assert.rejects(f.read('.ka/state/series/migration.json'), { code: 'ENOENT' });
  assert.equal((await f.read('cache/screenplay/正式资产.json')).assets[0].assetId, 'CHR-001-S00');
});
