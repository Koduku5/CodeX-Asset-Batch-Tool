import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, access, writeFile, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { nativeSessionFixture } from './fixtures/screenplay-native-session.mjs';
import { coverageAnswerFixture, resolutionAnswerFixture } from './fixtures/screenplay-resolution.mjs';
import Ajv2020 from 'ajv/dist/2020.js';
import { SeriesAssetLibrary, normalizeSeriesSettings } from '../src/server/series-assets.mjs';
import { locateKeyEvidence, packCandidateEvidence } from '../src/server/screenplay-pipeline/key-evidence.mjs';
import { runParallelAssetMatching, buildRelatedMatchTasks } from '../src/server/screenplay-pipeline/parallel-asset-matching.mjs';
import { episodeCandidateOutputSchema } from '../src/server/screenplay-pipeline/episode-candidate-schema.mjs';
import { createSoftwareWorkspace } from '../src/server/software-workspace.mjs';
import { createScreenplayPipelineSupervisor } from '../src/server/screenplay-pipeline-supervisor.mjs';
import { installScreenplayAgentPromptFixtures } from './fixtures/screenplay-agent-prompts.mjs';
import { evaluateAssetMatching } from '../src/server/screenplay-pipeline/asset-matching-evaluation.mjs';
import { writeCurrentFormalAssets } from '../src/server/screenplay-pipeline/current-formal-assets.mjs';
import { IdentitySealStore } from '../src/server/screenplay-pipeline/identity-seal-store.mjs';
import { projectApprovedAssetIdentities } from '../src/server/screenplay-pipeline/approved-formal-boundary.mjs';
import { createGalleryService } from '../src/server/gallery-service.mjs';
import { createSeriesProductionService } from '../src/server/series-production-service.mjs';

const temporary = async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-series-test-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  return root;
};
const fact = { sceneIndex: 1, sourceSpan: { startByte: 0, endByte: 6 }, text: '小明' };
const candidate = (id, name = '小明', episodeIndex = 1) => ({
  candidateId: id, proposedName: name, category: 'characters', episodeIndex,
  sourceFingerprint: 'a'.repeat(64), scriptSetting: '', occurrenceFacts: [fact],
  entity: { localId: `local-${id}`, name, aliases: [], evidence: [fact] }
});
const invocationFor = (candidates) => ({ inputFingerprint: 'b'.repeat(64),
  rules: { fingerprint: 'c'.repeat(64) }, sourceFingerprint: 'a'.repeat(64),
  episodeCandidateResults: [{ candidates }] });
const operationsFor = (input, decision = 'new') => ({ operations: input.candidates.map((item) => ({
  type: 'group', category: item.category, candidateIds: [item.candidateId],
  referenceCandidateId: item.candidateId, identityCandidateId: item.candidateId,
  entityId: '', visualId: '', visualVersion: 0, decision, reviewReasons: [],
  inputFingerprint: input.inputFingerprint, rulesFingerprint: input.rulesFingerprint
})) });

test('v5 has entities, aliases, multiple visuals and only exact key evidence', () => {
  const schema = episodeCandidateOutputSchema({ episodeIndex: 1, category: 'characters', sourceFingerprint: 'a'.repeat(64) });
  const validate = new Ajv2020().compile(schema);
  const quote = { sceneIndex: 1, text: '小明身穿白衣。' };
  const output = { episodeIndex: 1, category: 'characters', sourceFingerprint: 'a'.repeat(64),
    entities: [{ name: '小明', aliases: [], evidence: [quote], visualForms: [
      { proposedName: '小明白衣', scriptSetting: quote.text, evidence: [quote] },
      { proposedName: '小明红衣', scriptSetting: '', evidence: [quote] }
    ] }] };
  assert.equal(validate(output), true);
  output.entities[0].aliases = [{ name: '黑衣人', evidence: [] }];
  assert.equal(validate(output), false);
});

test('evidence rejects missing and ambiguous quotes, preserving UTF-8 positions', () => {
  const normalizedText = '前言。小明不是黑衣人。';
  const episode = { scenes: [{ sceneIndex: 1, sourceSpan: { startByte: 0, endByte: Buffer.byteLength(normalizedText) } }] };
  const document = { normalizedText };
  const located = locateKeyEvidence({ quote: { sceneIndex: 1, text: '小明不是黑衣人。' }, episode, document });
  assert.equal(located.sourceSpan.startByte, Buffer.byteLength('前言。'));
  assert.throws(() => locateKeyEvidence({ quote: { sceneIndex: 1, text: '小明是黑衣人' }, episode, document }));
  assert.throws(() => locateKeyEvidence({ quote: { sceneIndex: 1, text: '小明' },
    episode: { scenes: [{ sceneIndex: 1, sourceSpan: { startByte: 0, endByte: 50 } }] }, document: { normalizedText: '小明看着小明。' } }));
});

test('transport dedup never collapses same-name candidate identities', () => {
  const packed = packCandidateEvidence([candidate('one'), candidate('two')]);
  assert.equal(packed.candidates.length, 2);
  assert.notEqual(packed.candidates[0].entity.localId, packed.candidates[1].entity.localId);
  assert.equal(Object.keys(packed.evidence).length, 1);
  assert.equal(Object.values(packed.texts).filter((text) => text === '小明').length, 1);
});

test('independent tasks run concurrently and large evidence reaches the model intact', async () => {
  const candidates = Array.from({ length: 130 }, (_, i) => candidate(`id-${i}`, `人物${i}`));
  let active = 0; let maximum = 0;
  const result = await runParallelAssetMatching({ invocation: invocationFor(candidates), control: {}, runTurn: async (input) => {
    active++; maximum = Math.max(maximum, active);
    await new Promise((resolve) => setTimeout(resolve, 10)); active--;
    return resolutionAnswerFixture(input, operationsFor);
  } });
  assert.ok(maximum > 1);
  assert.equal(result.operations.length, 130);
  const large = candidate('one');
  large.scriptSetting = '完整原文'.repeat(10000);
  const compared = await runParallelAssetMatching({ invocation: invocationFor([large]), runTurn: async input => {
    if (input.phase === 'association_coverage') return coverageAnswerFixture(input);
    assert.equal(input.texts[input.cases[0].candidates[0].settingTextId], large.scriptSetting);
    return resolutionAnswerFixture(input, operationsFor);
  } });
  assert.notEqual(compared.operations[0].decision, 'pending');
});

test('late evidenced alias joins a comparison task, not a host identity', () => {
  const earlier = candidate('mask', '黑衣人');
  const later = candidate('reveal', '小明', 80);
  later.entity.aliases.push({ name: '黑衣人', evidence: [fact] });
  const tasks = buildRelatedMatchTasks([earlier, later]);
  assert.equal(tasks[0].members.length, 2);
  assert.notEqual(tasks[0].members[0].entity.localId, tasks[0].members[1].entity.localId);
});

test('OFF performs no library I/O; cross-season reuse preserves absent and changed forms', async (context) => {
  const root = await temporary(context);
  const library = new SeriesAssetLibrary(root);
  assert.deepEqual(normalizeSeriesSettings(), { enabled: false, seriesId: null, seasonNumber: null });
  assert.equal(await library.snapshot({ enabled: false }), null);
  assert.equal(await library.publish({ settings: { enabled: false } }), null);
  await assert.rejects(access(library.root));
  const first = await library.create('小明系列');
  const settings = { enabled: true, seriesId: first.seriesId, seasonNumber: 1 };
  const base = { entityKey: 'xiaoming', entityId: '', entityName: '小明', category: 'characters', aliases: [], decision: 'new', scriptSetting: '' };
  const s1 = await library.publish({ settings, snapshot: first, projectId: 's1', sealId: 'seal1', assets: [
    { ...base, assetId: 'A', assetName: '默认' }, { ...base, assetId: 'B', assetName: '金瞳变身', scriptSetting: '金色瞳孔' }
  ] });
  assert.equal(new Set(s1.assets.map((item) => item.entityId)).size, 1);
  const snapshot2 = await library.read(first.seriesId);
  const old = s1.assets[0];
  await library.publish({ settings: { ...settings, seasonNumber: 2 }, snapshot: snapshot2,
    projectId: 's2', sealId: 'seal2', assets: [{ ...base, ...old, decision: 'reuse' }] });
  const snapshot3 = await library.read(first.seriesId);
  await library.publish({ settings: { ...settings, seasonNumber: 3 }, snapshot: snapshot3,
    projectId: 's3', sealId: 'seal3', assets: [
      { ...base, ...s1.assets[1], decision: 'reuse' },
      { ...base, entityId: old.entityId, assetId: 'C', assetName: '红瞳变身', scriptSetting: '赤红瞳孔' }
    ] });
  const current = await library.read(first.seriesId);
  assert.equal(current.entities.length, 1);
  assert.equal(current.visuals.length, 3);
  assert.equal(current.visuals.find((item) => item.visualId === s1.assets[1].visualId).scriptSetting, '金色瞳孔');
  assert.equal(current.seasons[1].assets.length, 1);
  await assert.rejects(library.publish({ settings, snapshot: snapshot2, projectId: 'conflict', sealId: 'conflict',
    assets: [{ ...base, entityId: old.entityId }] }), { code: 'SERIES_RECHECK_REQUIRED' });
});

test('new project public pipeline extracts nested candidates, merges and publishes a series season', async (context) => {
  const root = await temporary(context);
  const engineRoot = join(root, 'engine');
  await installScreenplayAgentPromptFixtures(engineRoot);
  const workspace = createSoftwareWorkspace({ softwareRoot: join(root, 'software'), engineRoot });
  let secondSeason = false;
  const supervisor = createScreenplayPipelineSupervisor({ workspace,
    runEpisodeSession: nativeSessionFixture((task, input) => {
      const name = secondSeason && input.episodeIndex === 1 ? '小红' : '小明';
      const quote = { sceneIndex: input.episode.scenes[0].sceneIndex, text: `${name}身穿白衣。` };
      return task.category === 'narrative' ? { narrativeEvents: [] } : { entities: task.category === 'people' && (!secondSeason || [1, 30].includes(input.episodeIndex)) ? [{
          name, category: 'characters', subjectKind: 'individual', aliases: [], evidence: [quote],
          visualForms: [{ proposedName: `${name}白衣`, scriptSetting: quote.text, visualDescription: '白衣',
            scriptSettingEvidence: [quote], evidence: [quote], occurrenceFacts: [quote] }]
        }] : [] };
    }), runMergeTurn: async (input) => {
      if (input.forms) return { assessments: input.forms.map(form => ({ formId: form.formId,
        status: 'assessed', level: 'general', reason: '在本集出场。', tags: [], focus: '', evidenceIds: form.evidenceIds })),
        links: [], requestedSceneIds: [] };
      return resolutionAnswerFixture(input, input => ({ operations: operationsFor(input).operations.map((op) => {
      const member = input.candidates.find((item) => item.candidateId === op.identityCandidateId);
      const entity = input.historicalEntities?.find((item) => item.name === member.entity.name);
      const visual = input.historicalVisuals?.find((item) => item.entityId === entity?.entityId);
      return visual ? { ...op, entityId: entity.entityId, visualId: visual.visualId, visualVersion: visual.version, decision: 'reuse' } : op;
      }) }));
    }
  });
  const project = await supervisor.createProject({ displayName: '第一季', screenplay: { filename: 's1.txt', buffer: Buffer.from('第一集\n第1场 室内\n小明身穿白衣。') } });
  const library = new SeriesAssetLibrary(workspace.workspaceRoot);
  const series = await library.create('测试系列');
  await workspace.configureSeriesAssets(project.projectId, { enabled: true, seriesId: series.seriesId, seasonNumber: 1 });
  const started = await supervisor.start({ projectId: project.projectId });
  await assert.rejects(workspace.configureSeriesAssets(project.projectId, { enabled: false }), { code: 'PROJECT_TASK_BUSY' });
  assert.equal(started.mergeBlocks.length, 1);
  const result = await supervisor.extractEpisode({ projectId: project.projectId, episodeIndex: 1, operationId: 'extract-first' });
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].entity.name, '小明');
  assert.equal(Object.hasOwn(result.episode, 'text'), false);
  await supervisor.runScheduler({ projectId: project.projectId, operationId: 'schedule-first' });
  const review = await supervisor.startReview({ projectId: project.projectId });
  assert.equal(review.unresolvedCases.length, 0);
  await supervisor.sealReview({ projectId: project.projectId, operationId: 'seal-first', sourceRevision: review.draft.reference });
  const data = await library.read(series.seriesId);
  assert.equal(data.entities.length, 1);
  assert.equal(data.visuals.length, 1);
  assert.equal(data.seasons.length, 1);
  assert.equal(data.seasons[0].assets[0].assetId, 'CHAR-001-EP1-S01');
  assert.equal(data.visuals[0].sourceSeasonNumber, 1);
  assert.equal(data.visuals[0].sourceAssetId, 'CHAR-001-EP1-S01');
  await supervisor.sealReview({ projectId: project.projectId, operationId: 'seal-first', sourceRevision: review.draft.reference });
  assert.equal((await library.read(series.seriesId)).seasons.length, 1);
  const archived = await library.readSource(series.seriesId, result.sourceFingerprint);
  assert.ok(archived.normalizedText.includes('小明身穿白衣。'));
  const currentProject = await workspace.getProject(project.projectId);
  const seal = await new IdentitySealStore(currentProject.projectRoot).readCurrent();
  await writeCurrentFormalAssets(currentProject.projectRoot, { expectedSha256: null, operationId: 'test-reviewed-publication',
    assets: projectApprovedAssetIdentities(seal).map((asset) => ({ ...asset, productionNotes: '白色校服制作说明' })) });
  const gallery = createGalleryService({ resolveProjectRoot: async (id) => (await workspace.getProject(id)).projectRoot });
  const catalog = await gallery.listStyles({ projectId: project.projectId });
  assert.equal(catalog.styles.length, 1, 'modern formal catalog does not depend on the legacy engine usage export');
  assert.equal(catalog.styles[0].assetId, 'CHAR-001-EP1-S01');
  assert.equal(catalog.styles[0].creationSource.seasonNumber, 1);
  assert.deepEqual((await gallery.listStyles({ projectId: project.projectId })).styles, catalog.styles);

  // Real gallery receipt history is published before the next season freezes its snapshot.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const historyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');
  const imageId = (label) => `img-${createHash('sha256').update(label).digest('hex')}`;
  const sourceImages = [imageId('season-source-current'), imageId('season-source-history')];
  await mkdir(join(currentProject.projectRoot, '输出/资产图/角色'), { recursive: true });
  for (const [index, bytes] of [png, historyPng].entries()) {
    const sourcePath = `输出/资产图/角色/CHAR-001-EP1-S01_小明白衣${index ? '-历史' : ''}.png`;
    await writeFile(join(currentProject.projectRoot, sourcePath), bytes);
    await gallery.registerReceipt({ projectId: project.projectId, receipt: {
      assetId: 'CHAR-001-EP1-S01', assetName: '小明白衣', assetType: 'characters',
      imageId: sourceImages[index], sourcePath, backend: 'builtin', status: index ? 'history' : 'current'
    } });
  }
  const sourceReceipts = await Promise.all(sourceImages.map((id) => readFile(join(currentProject.projectRoot, '.ka/state/gallery/receipts', `${id}.json`))));
  const production = createSeriesProductionService({ workspace, galleryService: gallery });
  for (const item of await production.syncAll()) if (item.status === 'rejected') throw item.reason;
  const sourceLibrary = await library.read(series.seriesId);
  const sourceVisual = sourceLibrary.visuals[0];
  const sourceSeason = structuredClone(sourceLibrary.seasons[0]);
  assert.equal(sourceVisual.galleryImageId, sourceImages[0], JSON.stringify({ sourceLibrary, gallery: await gallery.listStyles({ projectId: project.projectId }) }));

  secondSeason = true;
  const screenplay = Array.from({ length: 30 }, (_, index) => `第${index + 1}集\n第1场 室内\n${index === 0 ? '小红身穿白衣。' : index === 29 ? '小明身穿白衣。' : '空镜。'}`).join('\n');
  const next = await supervisor.createProject({ displayName: '第二季', screenplay: { filename: 's2.txt', buffer: Buffer.from(screenplay) } });
  await workspace.configureSeriesAssets(next.projectId, { enabled: true, seriesId: series.seriesId, seasonNumber: 2 });
  await supervisor.start({ projectId: next.projectId });
  await supervisor.runScheduler({ projectId: next.projectId, operationId: 'schedule-second' });
  const secondReview = await supervisor.startReview({ projectId: next.projectId });
  assert.equal(secondReview.unresolvedCases.length, 0);
  await supervisor.sealReview({ projectId: next.projectId, operationId: 'seal-second', sourceRevision: secondReview.draft.reference });
  const nextProject = await workspace.getProject(next.projectId);
  const nextSeal = await new IdentitySealStore(nextProject.projectRoot).readCurrent();
  const expectedIds = ['CHAR-001-EP1-S02', 'CHAR-002-EP30-S01'];
  assert.deepEqual(nextSeal.assets.map((asset) => asset.assetId), expectedIds);
  await writeCurrentFormalAssets(nextProject.projectRoot, { expectedSha256: null, operationId: 'test-second-publication',
    assets: projectApprovedAssetIdentities(nextSeal).map((asset) => ({ ...asset, productionNotes: '白色校服制作说明' })) });
  const secondCatalog = await gallery.listStyles({ projectId: next.projectId });
  const reusedStyle = secondCatalog.styles.find((style) => style.assetId === expectedIds[1]);
  assert.equal(reusedStyle.entityId, sourceVisual.entityId);
  assert.equal(reusedStyle.creationSource.projectId, project.projectId);
  assert.equal(reusedStyle.creationSource.galleryStyleId, catalog.styles[0].galleryStyleId);
  assert.equal(reusedStyle.firstFormalBinding.assetId, 'CHAR-001-EP1-S01');
  assert.equal(reusedStyle.currentFormalBinding.assetId, expectedIds[1]);
  const synced = await production.sync(next.projectId);
  assert.equal(synced.needsRegistration, undefined, 'modern publication must reach production without a legacy usage sidecar');
  const reused = synced.assets.find((asset) => asset.assetId === expectedIds[1]);
  assert.equal(reused.status, 'reused');
  assert.equal(reused.sourceAssetId, 'CHAR-001-EP1-S01');
  assert.deepEqual((await gallery.readImage({ projectId: next.projectId, imageId: reused.imageId })).bytes, png);
  const after = await gallery.listStyles({ projectId: next.projectId });
  assert.equal(after.styles.length, 2);
  assert.equal(after.styles.find((style) => style.assetId === expectedIds[1]).currentImageId, reused.imageId);
  assert.equal((await production.sync(next.projectId)).assets.find((asset) => asset.assetId === expectedIds[1]).imageId, reused.imageId);
  await supervisor.sealReview({ projectId: next.projectId, operationId: 'seal-second', sourceRevision: secondReview.draft.reference });
  const latest = await library.read(series.seriesId);
  assert.equal(latest.visuals.length, 2, 'reuse must not register another visual');
  assert.deepEqual(latest.seasons.find((season) => season.projectId === project.projectId), sourceSeason);
  assert.equal(latest.visuals.find((visual) => visual.visualId === sourceVisual.visualId).sourceAssetId, 'CHAR-001-EP1-S01');
  assert.equal(latest.seasons.find((season) => season.projectId === next.projectId).assets[1].visualId, sourceVisual.visualId);
  assert.deepEqual(await Promise.all(sourceImages.map((id) => readFile(join(currentProject.projectRoot, '.ka/state/gallery/receipts', `${id}.json`)))), sourceReceipts);
  assert.deepEqual((await gallery.readImage({ projectId: project.projectId, imageId: sourceImages[1] })).bytes, historyPng);
  assert.equal((await gallery.listStyles({ projectId: project.projectId })).styles[0].currentImageId, sourceImages[0]);

  // Reject a mismatched stable reference without guessing from the public ID
  // or replacing the published series season with the legacy bootstrap.
  const usagePath = join(nextProject.projectRoot, 'cache/screenplay/asset-matching/season-usage.json');
  const usageBytes = await readFile(usagePath);
  const invalidUsage = JSON.parse(usageBytes);
  invalidUsage.assets[1].visualId = invalidUsage.assets[0].visualId;
  await writeFile(usagePath, JSON.stringify(invalidUsage));
  const beforeInvalidSync = await library.read(series.seriesId);
  await assert.rejects(production.sync(next.projectId), { code: 'SERIES_PUBLICATION_MISMATCH' });
  assert.deepEqual(await library.read(series.seriesId), beforeInvalidSync);
  await writeFile(usagePath, usageBytes);

  // Before season-local numbering, reviewed visuals omitted origin metadata.
  // The old published season relationship remains the authority for recovery.
  const oldLibrary = await library.read(series.seriesId);
  const oldVisual = oldLibrary.visuals.find((visual) => visual.visualId === sourceVisual.visualId);
  delete oldVisual.sourceProjectId;
  delete oldVisual.sourceSeasonNumber;
  delete oldVisual.sourceAssetId;
  await writeFile(join(await library.path(series.seriesId), 'library.json'), JSON.stringify(oldLibrary));
  for (const item of await production.syncAll()) if (item.status === 'rejected') throw item.reason;
  const recoveredLibrary = await library.read(series.seriesId);
  const recoveredVisual = recoveredLibrary.visuals.find((visual) => visual.visualId === sourceVisual.visualId);
  assert.equal(recoveredVisual.sourceProjectId, project.projectId);
  assert.equal(recoveredVisual.sourceSeasonNumber, 1);
  assert.equal(recoveredVisual.sourceAssetId, 'CHAR-001-EP1-S01');
  assert.equal(recoveredLibrary.visuals.length, 2);
  assert.deepEqual((await gallery.readImage({ projectId: project.projectId, imageId: sourceImages[1] })).bytes, historyPng);
});

test('evaluation counts pending as unfinished and never inflates accuracy with duplicate IDs', () => {
  const cases = [{ caseId: 'visual-one', decision: 'reuse', expectedReuse: true,
    correctHistoricalCandidateFound: true, correct: true },
  { caseId: 'visual-two', decision: 'pending', expectedReuse: true,
    correctHistoricalCandidateFound: true, correct: true }];
  const report = evaluateAssetMatching(cases);
  assert.equal(report.automaticReusePrecision, 1);
  assert.equal(report.automaticCompletionAccuracy, 0.5);
  assert.equal(report.thresholdsMet, false);
  assert.throws(() => evaluateAssetMatching([cases[0], cases[0]]));
});

test('checkpoint replay preserves decisions and never re-dispatches unchanged matching', async () => {
  const cache = new Map();
  const invocation = invocationFor([candidate('cached')]);
  const options = { invocation, control: {}, readCheckpoint: async (key) => structuredClone(cache.get(key) ?? null),
    writeCheckpoint: async (key, value) => cache.set(key, structuredClone(value)) };
  const first = await runParallelAssetMatching({ ...options, runTurn: async (input) => resolutionAnswerFixture(input, operationsFor) });
  const second = await runParallelAssetMatching({ ...options, runTurn: () => assert.fail('cache must avoid repeated calls') });
  assert.deepEqual(second.operations, first.operations);
});

test('same visual can have new art without rewriting an older season image binding', async (context) => {
  const root = await temporary(context);
  const library = new SeriesAssetLibrary(root);
  const snapshot = await library.create('图片版本');
  const settings = { enabled: true, seriesId: snapshot.seriesId, seasonNumber: 1 };
  const asset = { assetId: 'A', entityKey: 'one', entityId: '', entityName: '小明', category: 'characters',
    aliases: [], decision: 'new', assetName: '小明默认', scriptSetting: '' };
  const first = await library.publish({ settings, snapshot, projectId: 's1', sealId: 'seal1', assets: [asset] });
  const firstPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const secondPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');
  const image = await library.addImage({ seriesId: snapshot.seriesId, ...first.assets[0], projectId: 's1', sealId: 'seal1',
    bytes: firstPng, styleId: 'anime' });
  const next = await library.read(snapshot.seriesId);
  const second = await library.publish({ settings: { ...settings, seasonNumber: 2 }, snapshot: next,
    projectId: 's2', sealId: 'seal2', assets: [{ ...asset, ...first.assets[0], decision: 'reuse' }] });
  await library.addImage({ seriesId: snapshot.seriesId, ...second.assets[0], projectId: 's2', sealId: 'seal2',
    bytes: secondPng, styleId: 'anime' });
  const current = await library.read(snapshot.seriesId);
  assert.equal(current.visuals.length, 1);
  assert.equal(current.visuals[0].images.length, 2);
  assert.equal(current.seasons[0].assets[0].images.anime, image.imageId);
  assert.notEqual(current.seasons[1].assets[0].images.anime, image.imageId);
  assert.deepEqual(await library.readImage(snapshot.seriesId, image.imageId), firstPng);
  await library.pinImage({ seriesId: snapshot.seriesId, projectId: 's2', sealId: 'seal2', assetId: 'A', imageId: image.imageId, styleId: 'anime' });
  assert.equal((await library.read(snapshot.seriesId)).seasons[1].assets[0].images.anime, image.imageId);
  await assert.rejects(library.pinImage({ seriesId: snapshot.seriesId, projectId: 's2', sealId: 'seal2', assetId: 'A', imageId: image.imageId, styleId: 'cg' }), { code: 'SERIES_IMAGE_INVALID' });
  await assert.rejects(library.addImage({ seriesId: snapshot.seriesId, ...second.assets[0], projectId: 's2', sealId: 'seal2', bytes: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), styleId: 'anime' }), { code: 'SERIES_IMAGE_INVALID' });
});
