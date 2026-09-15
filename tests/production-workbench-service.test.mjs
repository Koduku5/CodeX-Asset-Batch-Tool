import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, writeFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createWorkbenchFixture } from './fixtures/production-workbench.mjs';
import { readProductionWorkbench } from '../src/server/production-workbench-service.mjs';
import { IdentitySealStore } from '../src/server/screenplay-pipeline/identity-seal-store.mjs';
import { writeCurrentFormalAssets } from '../src/server/screenplay-pipeline/current-formal-assets.mjs';
import { projectApprovedAssetIdentities } from '../src/server/screenplay-pipeline/approved-formal-boundary.mjs';
import { screenplayPipelinePaths } from '../src/server/screenplay-pipeline/contracts.mjs';
import { readDirectoryImportance } from '../src/server/screenplay-pipeline/directory-importance-service.mjs';
const narrativeRoot = root => join(screenplayPipelinePaths(root).formalAssets, '..');
import { createExternalAssetRegistrationService } from '../src/server/external-asset-registration-service.mjs';
import { handleProductionWorkbenchApiRoute } from '../src/server/routes/api/production-workbench-api-route.mjs';
import { ensureCurrentProjectLayoutV4 } from '../src/server/project-storage/current-project-layout.mjs';
import { readProductionWorkbenchStatus } from '../src/server/production-workbench-status.mjs';
import { readProductionWorkbenchIndex } from '../src/server/production-workbench-index.mjs';
import { readProductionWorkbenchWorkspace } from '../src/server/production-workbench-workspace.mjs';
import { readProductionWorkbenchEvidencePage, writeProductionWorkbenchEvidenceDataset } from '../src/server/production-workbench-evidence-pages.mjs';

test('workbench reads complete merged/draft/seal/formal queues with verified repeated occurrences and source reuse', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-production-workbench-'));
  if (!process.env.KA_KEEP_WORKBENCH_FIXTURE) t.after(() => rm(root, { recursive: true, force: true }));
  const fixture = await createWorkbenchFixture(root);
  const { project, supervisor, calls } = fixture;
  const paths = screenplayPipelinePaths(project.projectRoot);
  const beforeCalls = { ...calls };
  const merged = await readProductionWorkbench(project);
  assert.equal(merged.sourceKind, 'draft');
  assert.equal(merged.assets.length, 6);
  await assert.rejects(access(paths.identityReviewCurrent), { code: 'ENOENT' });
  await assert.rejects(access(paths.identitySealCurrent), { code: 'ENOENT' });
  assert.deepEqual(calls, beforeCalls);
  const lightweight = await readProductionWorkbenchStatus(project);
  assert.equal(lightweight.projectId, project.projectId);
  assert.equal(lightweight.assetCount, 6);
  assert.equal(lightweight.review.available, true);
  assert.equal(lightweight.review.unresolvedCount, merged.review.cases.length);
  assert.equal(lightweight.pollAfterMs, 5000);
  assert.equal(Object.hasOwn(lightweight, 'assets'), false);
  assert.equal(Object.hasOwn(lightweight, 'worldOverview'), false);
  assert.deepEqual(Object.keys(lightweight.production.notes).sort(), ['failed', 'generating', 'missing', 'ready', 'stale', 'total']);
  const reviewIndex = await readProductionWorkbenchIndex(project);
  assert.equal(reviewIndex.assetCount, 6);
  assert.deepEqual(reviewIndex.items.map(item => item.key), merged.assets.map(item => item.key));
  assert.ok(reviewIndex.items.every(item => !Object.hasOwn(item, 'productionNotes')
    && !Object.hasOwn(item, 'occurrences') && !Object.hasOwn(item, 'identityFacts')));
  const black = merged.assets.find((asset) => asset.assetName === '小明【黑色校服】');
  const white = merged.assets.find((asset) => asset.assetName === '小明【白色礼服】');
  const draftWorkspace = await readProductionWorkbenchWorkspace(project, black.key);
  assert.equal(draftWorkspace.workspace.key, black.key);
  assert.equal(draftWorkspace.workspace.assetId, null, 'stable draft key works before a formal ID exists');
  assert.equal(draftWorkspace.workspace.productionNotes, black.productionNotes);
  assert.equal(draftWorkspace.workspace.occurrenceCount, black.occurrences.length);
  assert.equal(draftWorkspace.workspace.evidenceCounts.script, black.scriptEvidence.length);
  assert.equal(draftWorkspace.workspace.evidenceCounts.importance, black.importanceEvidence.length);
  assert.equal(Object.hasOwn(draftWorkspace.workspace, 'occurrences'), false);
  assert.equal(Object.hasOwn(draftWorkspace.workspace, 'scriptEvidence'), false);
  await writeProductionWorkbenchEvidenceDataset(project.projectRoot, merged, black.key, 'occurrences');
  const occurrencePage = await readProductionWorkbenchEvidencePage(project,
    { key: black.key, kind: 'occurrences', limit: 2 });
  assert.equal(occurrencePage.total, black.occurrences.length);
  assert.equal(occurrencePage.items.length, 2);
  assert.ok(occurrencePage.nextCursor);
  const occurrenceRemainder = await readProductionWorkbenchEvidencePage(project,
    { key: black.key, kind: 'occurrences', cursor: occurrencePage.nextCursor, limit: 2 });
  assert.deepEqual([...occurrencePage.items, ...occurrenceRemainder.items].map(item => item.text),
    black.occurrences.map(item => item.text));
  assert.equal(new Set([...occurrencePage.items, ...occurrenceRemainder.items]
    .map(item => item.locationKey)).size, black.occurrences.length);
  const changedEvidence = structuredClone(merged);
  changedEvidence.revision = `${merged.revision}:changed-for-cache-test`;
  changedEvidence.assets.find(asset => asset.key === black.key).occurrences[0].text += '（变化）';
  await writeProductionWorkbenchEvidenceDataset(project.projectRoot, changedEvidence, black.key, 'occurrences');
  await assert.rejects(readProductionWorkbenchEvidencePage(project,
    { key: black.key, kind: 'occurrences', cursor: occurrencePage.nextCursor, limit: 2 }),
  { code: 'PRODUCTION_EVIDENCE_CURSOR_STALE' });
  await writeProductionWorkbenchEvidenceDataset(project.projectRoot, merged, black.key, 'occurrences');
  assert.equal(black.entityId, white.entityId);
  assert.equal(black.occurrences.length, 3, 'two appearances in EP1 and one in EP3 stay separate');
  assert.deepEqual(black.occurrences.map((item) => item.episodeIndex), [1, 1, 3]);
  assert.ok(black.occurrences.every((item) => item.location.includes('第1场') && item.sourceSpan && item.sourceFingerprint));
  assert.ok(black.scriptEvidence.length);
  assert.equal(black.importance.status, 'assessed');
  assert.equal(black.importance.stale, false);
  assert.ok(black.importanceEvidence.length);
  assert.equal(black.importance.source, 'program');
  assert.equal(black.importance.computation.visualEpisodes, 2);
  const reused = merged.assets.find((asset) => asset.isReuse);
  assert.equal(reused.assetName, '老王【灰色常服】');
  assert.match(reused.productionNotes, /来源季完整制作说明/);
  assert.equal(reused.occurrences.length, 1);

  const review = await supervisor.startReview({ projectId: project.projectId });
  assert.equal(review.unresolvedCases.length, 0);
  const draft = await readProductionWorkbench(project);
  assert.equal(draft.assets.length, 6, 'no ambiguity is not an empty workbench');
  await supervisor.sealReview({ projectId: project.projectId, operationId: 'fixture-seal', sourceRevision: review.draft.reference });
  const sealed = await readProductionWorkbench(project);
  assert.equal(sealed.sourceKind, 'seal');
  assert.ok(sealed.assets.every((asset) => asset.assetId));
  const seal = await new IdentitySealStore(project.projectRoot).readCurrent();
  const catalog = await readDirectoryImportance(project.projectRoot);
  const assets = projectApprovedAssetIdentities(seal).map((asset) => ({ ...asset,
    assetName: asset.assetName.replace('白色礼服', '白色礼服·已核对'),
    importance: sealed.assets.find(row => row.assetId === asset.assetId).importance,
    productionNotes: '完整制作说明正文\n'.repeat(800) + '最后一段也必须显示。' }));
  const formal = await writeCurrentFormalAssets(project.projectRoot, { expectedSha256: null,
    operationId: 'fixture-publish', assets });
  await supervisor.generateWorldOverview({ projectId: project.projectId, operationId: 'fixture-world' });
  const ready = await readProductionWorkbench(project);
  assert.equal(ready.sourceKind, 'formal');
  assert.equal(ready.assets.find((asset) => asset.assetName.includes('已核对')).productionNotes, assets.find((asset) => asset.assetName.includes('已核对')).productionNotes);
  assert.equal(ready.assets.find((asset) => asset.isReuse).productionNotes, reused.productionNotes);
  assert.match(ready.worldOverview.text, /城门守卫/);
  const callsAfterGeneration = { ...calls };
  assert.deepEqual(await readProductionWorkbench(project), ready);
  assert.deepEqual(calls, callsAfterGeneration);

  await t.test('invalid program importance provenance is rejected without reading a legacy catalog', async () => {
    const path = join(narrativeRoot(project.projectRoot), 'directory-importance.json');
    const bytes = await readFile(path);
    const invalid = structuredClone(catalog);
    invalid.evidence[0].text = '这不是剧本里的原文';
    await writeFile(path, JSON.stringify(invalid));
    try { await assert.rejects(readProductionWorkbench(project), { code: 'DIRECTORY_IMPORTANCE_INVALID' }); }
    finally { await writeFile(path, bytes); }
  });
  await t.test('candidate source mismatch preserves production content without leaking old evidence', async () => {
    const path = join(paths.coreferenceCandidates, '第0001集.json');
    const bytes = await readFile(path);
    const corrupted = JSON.parse(bytes);
    corrupted.sourceFingerprint = 'b'.repeat(64);
    await writeFile(path, JSON.stringify(corrupted));
    try {
      const changed = await readProductionWorkbench(project);
      assert.equal(changed.assets.length, 6);
      assert.ok(changed.assets.every((asset) => asset.occurrences.length === 0 && asset.importanceEvidence.length === 0));
      assert.match(changed.assets[0].evidenceUnavailableReason, /校验失败/);
      assert.equal(changed.assets.find((asset) => asset.assetName.includes('已核对')).productionNotes,
        ready.assets.find((asset) => asset.assetName.includes('已核对')).productionNotes);
    } finally { await writeFile(path, bytes); }
  });
  await t.test('external registration owns same-ID production and ignores abandoned internal seals and evidence', async () => {
    const externalProject = { ...project, projectRoot: join(root, 'external-project') };
    await mkdir(externalProject.projectRoot);
    await ensureCurrentProjectLayoutV4(externalProject.projectRoot);
    const externalPaths = screenplayPipelinePaths(externalProject.projectRoot);
    const externalId = ready.assets[0].assetId;
    const registration = { version: 1, source: 'external-workbook', filename: '人工核对.xlsx', sha256: 'a'.repeat(64),
      registeredAt: '2026-09-08T00:00:00.000Z', assetCount: 2,
      assets: { 角色: [{ assetId: externalId, assetName: '人工核对的新名称', productionNotes: '人工核对的完整说明。', rowNumber: 2 },
        { assetId: 'CHAR-099-EP1-S02', assetName: '人工核对的新名称', productionNotes: '另一个同名对象。', rowNumber: 3 }],
      生物: [], 群演: [], 场景: [], 道具: [] } };
    const service = createExternalAssetRegistrationService({ resolveProjectRoot: async () => externalProject.projectRoot,
      materializeProjectRuntime: async () => {}, parseWorkbook: async () => registration });
      await service.registerWorkbook({ projectId: project.projectId, filename: '人工核对.xlsx', stream: Readable.from([Buffer.from('fixture')]) });
      await mkdir(join(externalPaths.identitySealCurrent, '..'), { recursive: true });
      await mkdir(narrativeRoot(externalProject.projectRoot), { recursive: true });
      await writeFile(externalPaths.identitySealCurrent, '{abandoned');
      await writeFile(join(narrativeRoot(externalProject.projectRoot), 'current.json'), JSON.stringify(catalog));
      const external = await readProductionWorkbench(externalProject);
      assert.equal(external.sourceKind, 'external');
      assert.equal(external.assets.length, 2);
      assert.equal(external.assets[0].assetName, '人工核对的新名称');
      assert.equal(external.assets[0].productionNotes, '人工核对的完整说明。');
      assert.notEqual(external.assets[0].entityId, external.assets[1].entityId, 'same names do not infer shared entities');
      assert.ok(external.assets.every((asset) => !asset.isReuse && asset.occurrences.length === 0
        && asset.importanceEvidence.length === 0 && asset.scriptEvidence.length === 0));
      assert.equal(external.worldOverview, null);
      await rm(externalPaths.formalAssets);
      await assert.rejects(readProductionWorkbench(externalProject), { code: 'FORMAL_ASSETS_STATE_INVALID' });
  });
  await t.test('split GET routes retain the frozen contract and the legacy monolith is removed', async () => {
    const response = {};
    const services = { ensureReady: async () => {}, softwareWorkspace: { getProject: async (id) => {
      assert.equal(id, project.projectId); return project;
    } } };
    const context = { requireMethod: (request, method) => { assert.equal(request.method, method); },
      requireEmptyBody: async () => {}, serviceHttpError: (error) => error,
      sendJson: (res, status, body) => Object.assign(res, { status, body }) };
    const pathname = `/api/projects/${project.projectId}/production-workbench`;
    await assert.rejects(handleProductionWorkbenchApiRoute({ request: { method: 'GET' }, response, pathname, services, context }),
      { code: 'PRODUCTION_WORKBENCH_MONOLITH_REMOVED', status: 404 });
    const statusResponse = {};
    assert.equal(await handleProductionWorkbenchApiRoute({ request: { method: 'GET' }, response: statusResponse,
      pathname: `${pathname}/status`, services, context }), true);
    assert.equal(statusResponse.status, 200);
    assert.equal(statusResponse.body.data.assetCount, 6);
    assert.equal(JSON.stringify(statusResponse.body).includes('occurrences'), false);
    assert.equal(JSON.stringify(statusResponse.body).includes('productionNotes'), false);
    const indexResponse = {};
    assert.equal(await handleProductionWorkbenchApiRoute({ request: { method: 'GET' }, response: indexResponse,
      pathname: `${pathname}/index`, services, context }), true);
    assert.equal(indexResponse.status, 200);
    assert.equal(indexResponse.body.data.items.length, 6);
    assert.equal(JSON.stringify(indexResponse.body).includes('occurrences'), false);
    const workspaceResponse = {};
    assert.equal(await handleProductionWorkbenchApiRoute({ request: { method: 'GET' }, response: workspaceResponse,
      pathname: `${pathname}/workspace/${encodeURIComponent(ready.assets[0].key)}`, services, context }), true);
    assert.equal(workspaceResponse.status, 200);
    assert.equal(workspaceResponse.body.data.workspace.key, ready.assets[0].key);
    assert.equal(JSON.stringify(workspaceResponse.body).includes('scriptEvidence'), false);
    const evidenceResponse = {};
    assert.equal(await handleProductionWorkbenchApiRoute({ request: { method: 'GET', url: `${pathname}/evidence/${encodeURIComponent(ready.assets[0].key)}/occurrences?limit=2` }, response: evidenceResponse,
      pathname: `${pathname}/evidence/${encodeURIComponent(ready.assets[0].key)}/occurrences`, services, context }), true);
    assert.equal(evidenceResponse.status, 200);
    assert.equal(evidenceResponse.body.data.assetKey, ready.assets[0].key);
    assert.ok(evidenceResponse.body.data.items.every(item => item.locationKey && item.text));
    await assert.rejects(handleProductionWorkbenchApiRoute({ request: { method: 'POST' }, response, pathname, services, context }));
    assert.deepEqual(calls, callsAfterGeneration);
  });
  if (process.env.KA_KEEP_WORKBENCH_FIXTURE) {
    console.log(JSON.stringify({ workbenchFixture: root, projectId: project.projectId, projectRoot: project.projectRoot,
      softwareRoot: fixture.workspace.softwareRoot, engineRoot: join(root, 'engine'), formalSha256: formal.sha256 }));
  }
});
