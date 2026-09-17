import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { preflightSeasonMigration, seasonalAssetId, migrationFiles } from '../src/server/season-migration-preflight.mjs';
import { createCurrentFormalAssetsDocument } from '../engine/scripts/lib/formal-assets-contract.mjs';
import { handleMultiSeasonApiRoute } from '../src/server/routes/api/multi-season-api-routes.mjs';
import { validateSeasonMigrationPreview } from '../src/ui/services/season-migration-contract.mjs';
import { toPublicHttpError } from '../src/server/public-http-error.mjs';
import { HttpError, exactRequestKeys } from '../src/server/server-http.mjs';

const put = async (path, value) => { await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, JSON.stringify(value)); };
async function fixture(t) {
  const projectRoot = await mkdtemp(join(tmpdir(), 'season-preflight-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const project = { projectId: 'preflight', projectRoot, seriesAssets: { enabled: false } };
  const assets = ['校服', '礼服'].map((form, index) => ({ assetId: `CHAR-00${index + 1}-EP1`, category: 'characters',
    assetName: `小明（${form}）`, productionNotes: '人工修订的生产说明', scriptSetting: '', sourceOrder: index + 1, appearanceCount: 1 }));
  await put(join(projectRoot, 'cache/screenplay/正式资产.json'), createCurrentFormalAssetsDocument(assets));
  await put(join(projectRoot, 'cache/screenplay/asset-identity-usage.json'), { version: 1, assets: assets.map((asset, index) => ({ ...asset,
    internalAssetId: `form-${index}`, internalEntityId: 'same-person', entityName: '小明', isDefault: index === 0, decision: 'new' })) });
  return { project, assets, put: (path, value) => put(join(projectRoot, path), value) };
}

test('season IDs retain native/external prefix, sequence and episode and replace an existing season', () => {
  assert.equal(seasonalAssetId('CHAR-012-EP3', 1), 'CHAR-012-EP3-S01');
  assert.equal(seasonalAssetId('ROLE-1000', 12), 'ROLE-1000-S12');
  assert.equal(seasonalAssetId('PROP-012-EP9-S07', 1), 'PROP-012-EP9-S01');
  assert.equal(seasonalAssetId('CHAR-012-EP3-S01', 1), 'CHAR-012-EP3-S01');
  assert.throws(() => seasonalAssetId('CHAR-012-anything', 1), { code: 'SEASON_ASSET_ID_INVALID' });
});

test('preflight groups confirmed styles, plans delivery paths and leaves every source byte unchanged', async (t) => {
  const f = await fixture(t);
  await f.put('输出/资产图/角色/CHAR-001-EP1_小明.png', 'image bytes');
  const before = await Promise.all((await migrationFiles(f.project.projectRoot, f.project.projectRoot)).map(async (path) => [path, await readFile(path, 'base64')]));
  const plan = await preflightSeasonMigration(f.project, 1);
  assert.equal(plan.assets.length, 2);
  assert.equal(plan.assets[0].entityId, plan.assets[1].entityId);
  assert.notEqual(plan.assets[0].folder, plan.assets[1].folder);
  assert.equal(plan.images.length, 1);
  assert.match(plan.images[0].to, /小明--[a-f0-9]+\/校服--[a-f0-9]+\/CHAR-001-EP1-S01_/u);
  assert.deepEqual(await Promise.all((await migrationFiles(f.project.projectRoot, f.project.projectRoot)).map(async (path) => [path, await readFile(path, 'base64')])), before);
  assert.equal((await preflightSeasonMigration(f.project, 1)).planHash, plan.planHash);
});

test('idle or paused unfinished queue blocks conversion; completed queue permits it', async (t) => {
  const f = await fixture(t);
  await f.put('cache/screenplay/出图队列.json', { items: [{ key: '角色:CHAR-001-EP1' }] });
  for (const status of ['idle', 'paused', 'failed', 'generating']) {
    await f.put('cache/screenplay/出图进度.json', { items: { '角色:CHAR-001-EP1': { status } } });
    await assert.rejects(preflightSeasonMigration(f.project, 1), { code: 'SEASON_BATCH_UNFINISHED' });
  }
  await f.put('cache/screenplay/出图进度.json', { items: { '角色:CHAR-001-EP1': { status: 'completed' } } });
  assert.equal((await preflightSeasonMigration(f.project, 1)).assets.length, 2);
  await f.put('cache/screenplay/.pipeline.execution.lock', { kind: 'still-draining' });
  await assert.rejects(preflightSeasonMigration(f.project, 1), { code: 'SEASON_EXECUTION_PENDING' });
});

test('path collision and missing identity fail without partial migration', async (t) => {
  const f = await fixture(t);
  await f.put('输出/资产图/角色/CHAR-001-EP1_小明.png', 'original');
  const plan = await preflightSeasonMigration(f.project, 1);
  await f.put(plan.images[0].to, 'unrelated output');
  await assert.rejects(preflightSeasonMigration(f.project, 1), { code: 'SEASON_PATH_CONFLICT' });
  await f.put('cache/screenplay/asset-identity-usage.json', { version: 1, assets: [] });
  await assert.rejects(preflightSeasonMigration(f.project, 1), { code: 'SEASON_IDENTITY_UNCONFIRMED' });
});

test('public preview does not acquire a maintenance lease or mutate project files', async (t) => {
  const f = await fixture(t);
  let response;
  await handleMultiSeasonApiRoute({ request: { method: 'POST' }, response: {}, pathname: '/api/multi-season-projects/preflight',
    services: { ensureReady: async () => {}, softwareWorkspace: { workspaceRoot: f.project.projectRoot, getProject: async () => f.project },
      taskRunner: { withProjectIdle: () => assert.fail('preview must not create its own execution lease') } },
    context: { requireMethod: () => {}, readJsonBody: async () => ({ projectId: f.project.projectId, seasonNumber: 1 }),
      exactRequestKeys: (value) => value,
      sendJson: (_response, _status, value) => { response = value; } } });
  assert.equal(response.data.assets.length, 2);
  assert.equal(validateSeasonMigrationPreview(response.data).projectId, f.project.projectId);
  await f.put('.ka/state/gallery/current-publication.json', { version: 1, phase: 'installing' });
  await assert.rejects(preflightSeasonMigration(f.project, 1), { code: 'SEASON_EXECUTION_PENDING' });
});

test('public preflight reports actionable migration conflicts without publishing unknown exceptions', async (t) => {
  const f = await fixture(t);
  await f.put('cache/screenplay/asset-identity-usage.json', { version: 1, assets: [] });
  const services = { ensureReady: async () => {},
    softwareWorkspace: { workspaceRoot: f.project.projectRoot, getProject: async () => f.project },
    taskRunner: { withProjectIdle: () => assert.fail('preflight must be read only') } };
  const invoke = () => handleMultiSeasonApiRoute({ request: { method: 'POST' }, response: {},
    pathname: '/api/multi-season-projects/preflight', services,
    context: { HttpError, exactRequestKeys,
      requireMethod: () => {}, readJsonBody: async () => ({ projectId: f.project.projectId, seasonNumber: 1 }),
      sendJson: () => assert.fail('preflight must reject missing identity') } });
  await assert.rejects(invoke(), (error) => {
    const publicError = toPublicHttpError(error);
    return publicError instanceof HttpError && publicError.status === 409
      && publicError.code === 'SEASON_IDENTITY_UNCONFIRMED'
      && publicError.message.includes('请先完成身份确认');
  });
  const unknown = Object.assign(new Error('private failure details'), { code: 'SEASON_UNKNOWN', status: 409 });
  services.softwareWorkspace.getProject = async () => { throw unknown; };
  await assert.rejects(invoke(), (error) => error === unknown && toPublicHttpError(error) === null);
});
