import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SeriesAssetLibrary } from '../src/server/series-assets.mjs';
import { projectHistoricalSnapshot, historicalEvidenceIds, createHistoricalContextReader,
  hydrateHistoricalFacts } from '../src/server/screenplay-pipeline/historical-retrieval.mjs';
import { buildRelatedMatchTasks } from '../src/server/screenplay-pipeline/matching-case-plan.mjs';
import { createWorkbenchFixture } from './fixtures/production-workbench.mjs';
import { readProductionWorkbench } from '../src/server/production-workbench-service.mjs';
import { initialProductionContent, noteBinding, writeProductionContent } from '../src/server/production-workbench-storage.mjs';
import { createProductionWorkbenchOperations } from '../src/server/production-workbench-operations.mjs';

const seriesId = 'series-00000000-0000-4000-8000-000000000001';
const settings = { enabled: true, seriesId, seasonNumber: 2 };
const fixture = () => ({ seriesId, revision: 3, entities: [{ entityId: 'H', category: 'characters', name: '陈平',
  aliases: [{ name: '顾医生', evidenceIds: ['alias'], scope: { seasonNumber: 1 } },
    { name: '后季代号', evidenceIds: ['future-alias'], scope: { seasonNumber: 3 } }],
  identityFacts: [{ statement: '医生', qualification: '曾任', evidenceIds: ['job'], scope: { seasonNumber: 1 } }],
  relationships: [] }], visuals: [
  { visualId: 'old', version: 1, entityId: 'H', sourceProjectId: 's1', sourceSeasonNumber: 1, evidenceIds: ['visual'] },
  { visualId: 'retired', version: 1, entityId: 'H', sourceProjectId: 's1', sourceSeasonNumber: 1, evidenceIds: ['visual'], retired: true },
  { visualId: 'future', version: 1, entityId: 'H', sourceProjectId: 's3', sourceSeasonNumber: 3, evidenceIds: ['future'] }
], seasons: [{ projectId: 's1', seasonNumber: 1, sealId: 'old', assets: [{ entityId: 'H', visualId: 'old' }] },
  { projectId: 's3', seasonNumber: 3, sealId: 'later', assets: [{ entityId: 'H', visualId: 'future' }] }], evidence: {
  alias: { sourceFingerprint: 's1', text: '顾医生原名陈平。' }, job: { sourceFingerprint: 's1', text: '陈平曾任医生。' },
  visual: { sourceFingerprint: 's1', text: '陈平的左手有伤。' },
  future: { sourceFingerprint: 's3', text: '陈平换上新军服。' }, 'future-alias': { sourceFingerprint: 's3', text: '新代号。' }
} });

test('earlier-season projection filters future facts and retains retired evidence without offering retired reuse', () => {
  const source = fixture(), before = structuredClone(source);
  const result = projectHistoricalSnapshot(source, settings);
  assert.deepEqual(source, before);
  assert.deepEqual(result.entities[0].aliases.map(alias => alias.name), ['顾医生']);
  assert.deepEqual(Object.keys(result.evidence).sort(), ['alias', 'job', 'visual']);
  assert.equal(result.seasons.length, 1);
  const candidate = { candidateId: 'C', category: 'characters', episodeIndex: 1, sourceFingerprint: 'current',
    proposedName: '顾医生', scriptSetting: '', keyEvidence: [], occurrenceFacts: [],
    entity: { localId: 'c', name: '顾医生', aliases: [], evidence: [] } };
  const [task] = buildRelatedMatchTasks([candidate], result);
  assert.deepEqual(task.input.historicalVisuals.map(visual => visual.visualId), ['old']);
  assert.ok(task.input.historicalEvidence.alias, 'alias source need not also be a visual source');
  assert.ok(task.input.historicalEvidence.job);
  assert.deepEqual(historicalEvidenceIds(result.entities, task.input.historicalVisuals).sort(), ['alias', 'job', 'visual']);
});

test('all categories and absent intermediate seasons remain eligible; OFF and unrelated series do not leak', () => {
  const snapshot = fixture();
  snapshot.entities[0].category = 'props';
  const result = projectHistoricalSnapshot(snapshot, { ...settings, seasonNumber: 3 });
  assert.equal(result.entities[0].category, 'props');
  assert.equal(result.visuals[0].sourceSeasonNumber, 1);
  assert.equal(projectHistoricalSnapshot(snapshot, { enabled: false }), null);
  assert.throws(() => projectHistoricalSnapshot(snapshot, { ...settings, seriesId: seriesId.replace(/1$/, '2') }), { code: 'SERIES_SNAPSHOT_INVALID' });
});

test('legally published legacy aliases and facts with unknown source seasons never leak through an older entity', async t => {
  const root = await mkdtemp(join(tmpdir(), 'historical-legacy-scope-')); t.after(() => rm(root, { recursive: true, force: true }));
  const library = new SeriesAssetLibrary(root), created = await library.create('旧来源兼容');
  const firstSettings = { ...settings, seriesId: created.seriesId, seasonNumber: 1 };
  const first = await library.publish({ settings: firstSettings, snapshot: created, projectId: 's1', sealId: 'seal-s1', assets: [{
    assetId: 'old', category: 'characters', entityKey: 'old-person', entityName: '陈平', assetName: '陈平默认',
    scriptSetting: '', aliases: [], decision: 'new', evidenceIds: [] }] });
  const snapshot = await library.read(created.seriesId), binding = first.assets[0];
  const unknownAliases = ['第三季才出现的代号', { name: '无来源季的医生别称', evidenceIds: [] }];
  await library.publish({ settings: { ...firstSettings, seasonNumber: 3 }, snapshot, projectId: 's3', sealId: 'seal-s3', assets: [{
    assetId: 'future', category: 'characters', entityId: binding.entityId, entityName: '陈平', decision: 'reuse',
    visualId: binding.visualId, visualVersion: binding.visualVersion, aliases: unknownAliases,
    identityFacts: [{ statement: '第三季的未定源职业', qualification: '', evidenceIds: [] }],
    relationships: [{ statement: '第三季的未定源关系', targetEntityId: null, evidenceIds: [] }],
    factProjectionScopes: [{ scope: { projectId: 's1', seasonNumber: 1, sealId: 'seal-s1' } }] }] });
  const authority = await library.read(created.seriesId), before = structuredClone(authority);
  assert.deepEqual(authority.entities[0].aliases, unknownAliases, 'the public legacy library accepts these representations');
  const projected = projectHistoricalSnapshot(authority, { ...firstSettings, seasonNumber: 2 });
  assert.deepEqual(projected.entities[0].aliases, []);
  assert.deepEqual(projected.entities[0].identityFacts, []);
  assert.deepEqual(projected.entities[0].relationships, []);
  assert.deepEqual(projected.entities[0].factProjectionScopes, []);
  assert.equal(projected.retrievalUnavailable.filter(item => item.code === 'HISTORICAL_FACT_SCOPE_UNAVAILABLE').length, 4);
  const calls = [];
  const hydrated = await hydrateHistoricalFacts({ snapshot: projected, workspace: { workspaceRoot: root,
    getProject: async id => { calls.push(id); throw Object.assign(new Error('old source missing'), { code: 'PROJECT_NOT_FOUND' }); } } });
  assert.deepEqual(calls, ['s1'], 'only an allowed prior locked source may restore the dropped legacy facts');
  assert.equal(hydrated.retrievalUnavailable.at(-1).code, 'PROJECT_NOT_FOUND');
  assert.deepEqual(hydrated.entities[0].aliases, []);
  assert.deepEqual(await library.read(created.seriesId), before);
});

test('missing old confirmed projects lower fact coverage without invoking extraction or changing history', async () => {
  const snapshot = fixture(); delete snapshot.entities[0].identityFacts;
  const before = structuredClone(snapshot), calls = [];
  const result = await hydrateHistoricalFacts({ snapshot: projectHistoricalSnapshot(snapshot, settings),
    workspace: { workspaceRoot: 'unused', getProject: async id => { calls.push(id); throw Object.assign(new Error('missing'), { code: 'PROJECT_NOT_FOUND' }); } } });
  assert.deepEqual(calls, ['s1']); assert.deepEqual(snapshot, before);
  assert.deepEqual(result.retrievalUnavailable.map(row => row.code), ['PROJECT_NOT_FOUND']);
});

test('dropped legacy aliases are restored only from the selected prior adopted source with their own source scope', async t => {
  const root = await mkdtemp(join(tmpdir(), 'historical-legacy-adopted-')); t.after(() => rm(root, { recursive: true, force: true }));
  const f = await createWorkbenchFixture(root), projectId = f.project.projectId;
  await f.supervisor.startReview({ projectId });
  let data = await readProductionWorkbench(f.project);
  const content = initialProductionContent(data);
  content.world = { genre: '悬疑', text: '人工核定背景。' };
  for (const asset of data.assets.filter(asset => !asset.isReuse)) content.notes[asset.key] = {
    ...noteBinding(asset), text: `${asset.assetName}的人工制作说明`, manual: true };
  await writeProductionContent(f.project.projectRoot, content);
  data = await readProductionWorkbench(f.project);
  await createProductionWorkbenchOperations({ workspace: f.workspace, supervisor: f.supervisor, delivery: {} })
    .lock({ projectId, operationId: 'legacy-alias-source-lock', expectedRevision: data.production.revision });
  const authority = await f.library.read(f.project.seriesAssets.seriesId), sourceHash = JSON.stringify(authority);
  const localEntityId = authority.visuals.find(visual => visual.sourceProjectId === projectId).entityId;
  const legacy = structuredClone(authority), entity = legacy.entities.find(entity => entity.entityId === localEntityId);
  entity.name = '后来采用的规范名';
  entity.aliases = ['小明', '第四季新增而来源不明的代号'];
  const projectionSettings = { ...f.project.seriesAssets, seasonNumber: 3 };
  const query = projectHistoricalSnapshot(legacy, projectionSettings), extractionCalls = f.calls.extraction;
  assert.deepEqual(query.entities.find(entity => entity.entityId === localEntityId).aliases, []);
  const hydrated = await hydrateHistoricalFacts({ workspace: f.workspace, snapshot: query, entityIds: [localEntityId] });
  const result = projectHistoricalSnapshot(hydrated, projectionSettings);
  const recovered = result.entities.find(entity => entity.entityId === localEntityId).aliases;
  assert.ok(recovered.length > 0);
  assert.ok(recovered.every(alias => alias.name === '小明' && alias.scope.projectId === projectId && alias.scope.seasonNumber === 2
    && alias.evidenceIds.length > 0 && alias.evidenceIds.every(id => result.evidence[id])));
  assert.equal(f.calls.extraction, extractionCalls, 'hydration reads the adopted source without extracting again');
  assert.equal(JSON.stringify(await f.library.read(f.project.seriesAssets.seriesId)), sourceHash);
});

test('structured facts from one season do not mark other old source seals as fully projected', async () => {
  const snapshot = fixture(), calls = [];
  snapshot.seasons.unshift({ projectId: 's0', seasonNumber: 1, sealId: 'unprojected', assets: [{ entityId: 'H', visualId: 'old' }] });
  snapshot.entities[0].factProjectionScopes = [{ scope: { projectId: 's1', seasonNumber: 1, sealId: 'old' } }];
  await hydrateHistoricalFacts({ snapshot: projectHistoricalSnapshot(snapshot, settings),
    workspace: { workspaceRoot: 'unused', getProject: async id => { calls.push(id); throw Object.assign(new Error('missing'), { code: 'PROJECT_NOT_FOUND' }); } } });
  assert.deepEqual(calls, ['s0']);
});

test('historical context reads its own frozen source and rejects another source or a missing scene', async t => {
  const root = await mkdtemp(join(tmpdir(), 'historical-context-')); t.after(() => rm(root, { recursive: true, force: true }));
  const library = new SeriesAssetLibrary(root), series = await library.create('历史补证');
  const text = '顾医生并不是来客口中的陈平。', sourceFingerprint = 'a'.repeat(64);
  const document = { sourceFingerprint, normalizedText: text,
    episodes: [{ episodeIndex: 7, scenes: [{ sceneIndex: 1, sourceSpan: { startByte: 0, endByte: Buffer.byteLength(text) } }] }] };
  await library.archiveSource(series.seriesId, document);
  const read = createHistoricalContextReader({ workspaceRoot: root, settings: { ...settings, seriesId: series.seriesId },
    snapshot: { seriesId: series.seriesId, evidence: { q: { sourceFingerprint } } } });
  assert.equal((await read({ sourceFingerprint, episodeIndex: 7, sceneIndex: 1 })).text, text);
  await assert.rejects(read({ sourceFingerprint: 'b'.repeat(64), episodeIndex: 7, sceneIndex: 1 }), { code: 'EVIDENCE_SOURCE_INVALID' });
  await assert.rejects(read({ sourceFingerprint, episodeIndex: 7, sceneIndex: 2 }), { code: 'EVIDENCE_SOURCE_INVALID' });
});

test('missing frozen historical archive exposes source insufficiency without inventing empty evidence', async t => {
  const root = await mkdtemp(join(tmpdir(), 'historical-missing-')); t.after(() => rm(root, { recursive: true, force: true }));
  const series = await new SeriesAssetLibrary(root).create('来源缺失'), sourceFingerprint = 'c'.repeat(64);
  const read = createHistoricalContextReader({ workspaceRoot: root, settings: { ...settings, seriesId: series.seriesId },
    snapshot: { seriesId: series.seriesId, evidence: { q: { sourceFingerprint } } } });
  await assert.rejects(read({ sourceFingerprint, episodeIndex: 2, sceneIndex: 3 }), {
    code: 'HISTORICAL_SOURCE_UNAVAILABLE', sourceKind: 'historical', sourceFingerprint,
    episodeIndex: 2, sceneIndex: 3, reasonCode: 'ENOENT'
  });
});
