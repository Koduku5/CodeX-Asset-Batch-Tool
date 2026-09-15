import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { convertPerformanceFixtureToExternal, createPerformanceWorkbenchFixture, PERFORMANCE_ASSET_COUNTS } from './fixtures/production-workbench-performance.mjs';
import { handleProductionWorkbenchApiRoute } from '../src/server/routes/api/production-workbench-api-route.mjs';

test('477-item performance fixture crosses the formal project and HTTP contracts without losing authority', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-production-performance-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixture = await createPerformanceWorkbenchFixture(root);
  assert.equal(fixture.workbench.assets.length, 477);
  assert.deepEqual(fixture.workbench.assets.map(asset => asset.assetId),
    fixture.formal.document.assets.map(asset => asset.assetId));
  assert.deepEqual(fixture.workbench.assets.map(asset => asset.sourceOrder),
    Array.from({ length: 477 }, (_, index) => index + 1));
  assert.deepEqual(Object.fromEntries(Object.keys(PERFORMANCE_ASSET_COUNTS).map(category => [category,
    fixture.workbench.assets.filter(asset => asset.category === category).length])), PERFORMANCE_ASSET_COUNTS);
  assert.ok(fixture.workbench.assets.some(asset => asset.isReuse));
  assert.ok(fixture.workbench.assets.some(asset => asset.occurrences.length > 1));
  assert.ok(fixture.workbench.assets.filter(asset => asset.occurrences.length >= 200).length >= 2);
  assert.ok(fixture.workbench.assets.some(asset => asset.scriptEvidence.length >= 2));
  const black = fixture.workbench.assets.find(asset => asset.assetName === '小明【黑色校服】');
  const white = fixture.workbench.assets.find(asset => asset.assetName === '小明【白色礼服】');
  assert.equal(black.entityId, white.entityId);
  assert.deepEqual(black.identityFacts, []);
  assert.deepEqual(black.relationships, []);
  assert.ok(fixture.workbench.assets.some(asset => asset.productionNotes.length > 5_000));
  assert.ok(fixture.workbench.assets.some(asset => asset.productionNotes.endsWith('锁定后的下一版草稿。')));
  assert.equal(fixture.formal.document.assets.length, 477);
  assert.equal(fixture.frozenBatch.candidateSnapshot.candidates.length, 477);
  assert.equal(fixture.frozenBatch.frozenProduction.source.sha256, fixture.formal.sha256);
  assert.equal(fixture.frozenBatch.active, true);

  const server = createServer(async (request, response) => {
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    const context = { requireMethod: (value, method) => assert.equal(value.method, method),
      requireEmptyBody: async () => {}, readJsonBody: async value => {
        const chunks = []; for await (const chunk of value) chunks.push(chunk);
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
      }, exactRequestKeys: (value, keys) => {
        assert.deepEqual(Object.keys(value).sort(), [...keys].sort()); return value;
      }, serviceHttpError: error => error,
      sendJson: (target, status, body) => { target.writeHead(status, { 'content-type': 'application/json' }); target.end(JSON.stringify(body)); } };
    const services = { ensureReady: async () => {}, softwareWorkspace: fixture.workspace,
      screenplayPipelineSupervisor: fixture.supervisor, screenplayPipelineDeliveryService: {} };
    try { if (!await handleProductionWorkbenchApiRoute({ request, response, pathname, services, context })) response.writeHead(404).end(); }
    catch (error) { response.writeHead(error.status ?? 500).end(JSON.stringify({ error: { message: error.message } })); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const address = server.address();
  const indexResponse = await fetch(`http://127.0.0.1:${address.port}/api/projects/${fixture.project.projectId}/production-workbench/index`);
  const indexBody = await indexResponse.json();
  assert.equal(indexResponse.status, 200);
  assert.equal(indexBody.data.items.length, 477);
  assert.deepEqual(indexBody.data.items.map(item => item.assetId), fixture.formal.document.assets.map(item => item.assetId));
  assert.deepEqual(indexBody.data.categoryCounts, PERFORMANCE_ASSET_COUNTS);
  assert.equal(JSON.stringify(indexBody).includes('productionNotes'), false);
  assert.equal(JSON.stringify(indexBody).includes('occurrences'), false);
  const firstKey = indexBody.data.items[0].key;
  const workspaceResponse = await fetch(`http://127.0.0.1:${address.port}/api/projects/${fixture.project.projectId}/production-workbench/workspace/${encodeURIComponent(firstKey)}`);
  const workspaceBody = await workspaceResponse.json();
  assert.equal(workspaceResponse.status, 200);
  assert.equal(workspaceBody.data.workspace.key, firstKey);
  assert.equal(workspaceBody.data.workspace.occurrenceCount,
    fixture.workbench.assets.find(asset => asset.key === firstKey).occurrences.length);
  assert.equal(workspaceBody.data.workspace.productionNotes,
    fixture.workbench.assets.find(asset => asset.key === firstKey).productionNotes);
  assert.equal(Object.hasOwn(workspaceBody.data.workspace, 'occurrences'), false);
  assert.equal(Object.hasOwn(workspaceBody.data.workspace, 'scriptEvidence'), false);
  const evidenceAsset = fixture.workbench.assets.find(asset => asset.occurrences.length >= 200);
  const evidenceItems = [];
  let evidenceCursor = null;
  let evidenceVersion = null;
  do {
    const evidenceUrl = new URL(`http://127.0.0.1:${address.port}/api/projects/${fixture.project.projectId}/production-workbench/evidence/${encodeURIComponent(evidenceAsset.key)}/occurrences`);
    evidenceUrl.searchParams.set('limit', '100');
    if (evidenceCursor) evidenceUrl.searchParams.set('cursor', evidenceCursor);
    const evidenceResponse = await fetch(evidenceUrl);
    const evidenceBody = await evidenceResponse.json();
    assert.equal(evidenceResponse.status, 200);
    evidenceVersion ??= evidenceBody.data.sourceVersion;
    assert.equal(evidenceBody.data.sourceVersion, evidenceVersion);
    assert.equal(evidenceBody.data.total, evidenceAsset.occurrences.length);
    assert.ok(evidenceBody.data.items.length <= 100);
    evidenceItems.push(...evidenceBody.data.items);
    evidenceCursor = evidenceBody.data.nextCursor;
  } while (evidenceCursor);
  assert.deepEqual(evidenceItems.map(item => item.text), evidenceAsset.occurrences.map(item => item.text));
  assert.equal(new Set(evidenceItems.map(item => item.locationKey)).size, evidenceItems.length);
  assert.ok(evidenceItems.every(item => item.episodeIndex && item.sceneIndex && item.location && item.sourceSpan));
  const editableAsset = fixture.workbench.assets.find(asset => !asset.isReuse && fixture.workbench.production.assetsByKey[asset.key]?.canEdit);
  const savedNote = `长制作说明\n${'必须完整保留。'.repeat(1_000)}`;
  const saveResponse = await fetch(`http://127.0.0.1:${address.port}/api/projects/${fixture.project.projectId}/production-workbench/production/asset`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      expectedRevision: fixture.workbench.production.revision, operationId: 'performance-delta-asset-save',
      assetKey: editableAsset.key, text: savedNote
    })
  });
  const saveBody = await saveResponse.json();
  assert.equal(saveResponse.status, 200);
  assert.equal(saveBody.data.kind, 'asset');
  assert.equal(saveBody.data.workspace.productionNotes, savedNote);
  assert.equal(Object.hasOwn(saveBody.data, 'assets'), false);
  assert.equal(Object.hasOwn(saveBody.data.workspace, 'occurrences'), false);
  assert.equal(Object.hasOwn(saveBody.data.workspace, 'scriptEvidence'), false);
  const operationResponse = await fetch(`http://127.0.0.1:${address.port}/api/projects/${fixture.project.projectId}/production-workbench/production/operations/performance-delta-asset-save`);
  assert.deepEqual(await operationResponse.json(), { ok: true, data: { completed: true } });
  const worldResponse = await fetch(`http://127.0.0.1:${address.port}/api/projects/${fixture.project.projectId}/production-workbench/production/world`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      expectedRevision: saveBody.data.production.revision, operationId: 'performance-delta-world-save',
      genre: '悬疑', text: '世界观局部保存，不返回全部资产。'
    })
  });
  const worldBody = await worldResponse.json();
  assert.equal(worldResponse.status, 200);
  assert.equal(worldBody.data.kind, 'world');
  assert.equal(worldBody.data.production.world.text, '世界观局部保存，不返回全部资产。');
  assert.equal(Object.hasOwn(worldBody.data, 'assets'), false);
  assert.equal(fixture.frozenBatch.frozenProduction.source.sha256, fixture.formal.sha256);
  const response = await fetch(`http://127.0.0.1:${address.port}/api/projects/${fixture.project.projectId}/production-workbench`);
  assert.equal(response.status, 404);
  const splitIndex = await (await fetch(`http://127.0.0.1:${address.port}/api/projects/${fixture.project.projectId}/production-workbench/index`)).json();
  assert.equal(splitIndex.data.items.length, 477);
  assert.equal(JSON.stringify(splitIndex).includes('scriptEvidence'), false);
  const external = await convertPerformanceFixtureToExternal(fixture);
  assert.equal(external.sourceKind, 'external');
  assert.equal(external.assets.length, 477);
  const externalById = new Map(external.assets.map(asset => [asset.assetId, asset]));
  assert.ok(fixture.formal.document.assets.every(asset => externalById.get(asset.assetId)?.assetName === asset.assetName));
  assert.ok(external.assets.every(asset => asset.occurrences.length === 0));
  assert.equal(fixture.frozenBatch.frozenProduction.source.sha256, fixture.formal.sha256,
    'the active run remains bound to the formal source frozen before the external import');
});
