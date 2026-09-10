import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { SeriesAssetLibrary } from '../src/server/series-assets.mjs';
import { projectHistoricalSnapshot, historicalEvidenceIds, createHistoricalContextReader,
  requireSeriesRetrievalSnapshot } from '../src/server/screenplay-pipeline/historical-retrieval.mjs';
import { buildRelatedMatchTasks } from '../src/server/screenplay-pipeline/matching-case-plan.mjs';
import { freezeSeriesRun, readSeriesChoices, refreshSeriesReviewSnapshot } from '../src/server/screenplay-pipeline/series-run.mjs';
import { readReviewSeriesSource } from '../src/server/screenplay-pipeline/identity-review-series-source.mjs';
import { screenplayPipelinePaths } from '../src/server/screenplay-pipeline/contracts.mjs';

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

test('unsupported unscoped aliases and facts remain explicit gaps without reopening completed prior projections', async t => {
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
  assert.deepEqual(authority.entities[0].aliases, unknownAliases, 'projection must not mutate the stored authority');
  const projected = projectHistoricalSnapshot(authority, { ...firstSettings, seasonNumber: 2 });
  assert.deepEqual(projected.entities[0].aliases, []);
  assert.deepEqual(projected.entities[0].identityFacts, []);
  assert.deepEqual(projected.entities[0].relationships, []);
  assert.deepEqual(projected.entities[0].factProjectionScopes,
    [{ scope: { projectId: 's1', seasonNumber: 1, sealId: 'seal-s1' } }]);
  assert.equal(projected.retrievalUnavailable.filter(item => item.code === 'HISTORICAL_FACT_SCOPE_UNAVAILABLE').length, 4);
  assert.deepEqual(await library.read(created.seriesId), before);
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

test('current frozen series state requires its stored retrieval projection and does not infer one from raw authority', () => {
  const snapshot = fixture(), retrievalSnapshot = projectHistoricalSnapshot(snapshot, settings);
  assert.equal(requireSeriesRetrievalSnapshot({ settings, snapshot, retrievalSnapshot }), retrievalSnapshot);
  assert.throws(() => requireSeriesRetrievalSnapshot({ settings, snapshot }), { code: 'SERIES_SNAPSHOT_INVALID' });
  assert.throws(() => requireSeriesRetrievalSnapshot({ settings, snapshot, retrievalSnapshot: null }), { code: 'SERIES_SNAPSHOT_INVALID' });
  assert.equal(requireSeriesRetrievalSnapshot({ settings: { enabled: false }, snapshot: null, retrievalSnapshot: null }), null);
});

test('historical visual flags sent to matching derive only from the current default assessment', () => {
  for (const [assessment, oldFlag, expected] of [[undefined, true, false],
    [{ status: 'undetermined', reason: '人工清空', evidenceIds: [], source: 'manual' }, true, false],
    [{ status: 'default', reason: '原文常服', evidenceIds: ['visual'], source: 'agent' }, false, true]]) {
    const snapshot = fixture();
    snapshot.visuals[0].isDefault = oldFlag;
    if (assessment) snapshot.visuals[0].defaultAssessment = assessment;
    const before = structuredClone(snapshot), projected = projectHistoricalSnapshot(snapshot, settings);
    const candidate = { candidateId: 'C', category: 'characters', episodeIndex: 1, sourceFingerprint: 'current',
      proposedName: '顾医生', scriptSetting: '', keyEvidence: [], occurrenceFacts: [],
      entity: { localId: 'c', name: '顾医生', aliases: [], evidence: [] } };
    const [task] = buildRelatedMatchTasks([candidate], projected);
    assert.equal(projected.visuals.find(visual => visual.visualId === 'old').isDefault, expected);
    assert.equal(task.input.historicalVisuals.find(visual => visual.visualId === 'old').isDefault, expected);
    assert.deepEqual(snapshot, before);
  }
});

test('normal base and refreshed review snapshots work while missing current retrieval state is rejected without migration', async t => {
  const root = await mkdtemp(join(tmpdir(), 'historical-current-frozen-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = { workspaceRoot: join(root, 'workspace') };
  await mkdir(workspace.workspaceRoot, { recursive: true });
  const library = new SeriesAssetLibrary(workspace.workspaceRoot), series = await library.create('当前快照');
  const project = { projectId: 'current-project', projectRoot: join(root, 'project'),
    seriesAssets: { ...settings, seriesId: series.seriesId } };
  await mkdir(project.projectRoot, { recursive: true });
  const sourceFingerprint = 'a'.repeat(64), frozen = await freezeSeriesRun(workspace, project, sourceFingerprint);
  assert.deepEqual(await readSeriesChoices(project), { entities: [], visuals: [] });
  const matchingRoot = join(dirname(screenplayPipelinePaths(project.projectRoot).formalAssets), 'asset-matching');
  const basePath = join(matchingRoot, 'series-snapshot.json');
  const unsupported = structuredClone(frozen); delete unsupported.retrievalSnapshot;
  await writeFile(basePath, JSON.stringify(unsupported));
  const before = await readFile(basePath, 'utf8');
  for (const read of [() => freezeSeriesRun(workspace, project, sourceFingerprint), () => readSeriesChoices(project),
    () => readReviewSeriesSource(project.projectRoot, { sourceFingerprint }), () => refreshSeriesReviewSnapshot(workspace, project)]) {
    await assert.rejects(read, { code: 'SERIES_SNAPSHOT_INVALID' });
    assert.equal(await readFile(basePath, 'utf8'), before);
  }
  await writeFile(basePath, JSON.stringify(frozen));
  await refreshSeriesReviewSnapshot(workspace, project);
  assert.deepEqual(await readSeriesChoices(project), { entities: [], visuals: [] });
  assert.deepEqual(await readReviewSeriesSource(project.projectRoot, { sourceFingerprint }), frozen.retrievalSnapshot);
});
