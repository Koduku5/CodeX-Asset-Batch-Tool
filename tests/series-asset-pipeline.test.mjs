import assert from 'node:assert/strict';
import { mkdtemp, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { nativeSessionFixture } from './fixtures/screenplay-native-session.mjs';
import { protagonistFixture } from './fixtures/directory-protagonists.mjs';
import { SeriesAssetLibrary, normalizeSeriesSettings } from '../src/server/series-assets.mjs';
import { locateKeyEvidence, packCandidateEvidence } from '../src/server/screenplay-pipeline/key-evidence.mjs';
import { createSoftwareWorkspace } from '../src/server/software-workspace.mjs';
import { createScreenplayPipelineSupervisor } from '../src/server/screenplay-pipeline-supervisor.mjs';
import { installScreenplayAgentPromptFixtures } from './fixtures/screenplay-agent-prompts.mjs';
import { writeCurrentFormalAssets } from '../src/server/screenplay-pipeline/current-formal-assets.mjs';
import { IdentitySealStore } from '../src/server/screenplay-pipeline/identity-seal-store.mjs';
import { projectApprovedAssetIdentities } from '../src/server/screenplay-pipeline/approved-formal-boundary.mjs';
import { createGalleryService } from '../src/server/gallery-service.mjs';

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
  const extractSession = nativeSessionFixture((task, input) => {
      const name = '小明';
      const quote = { sceneIndex: input.episode.scenes[0].sceneIndex, text: `${name}身穿白衣。` };
      return { entities: task.category === 'people' ? [{
          name, category: 'characters', subjectKind: 'individual', aliases: [], evidence: [quote],
          existingEntityId: null, revision: null,
          visualForms: [{ proposedName: `${name}白衣`, scriptSetting: quote.text, visualDescription: '白衣',
            existingVisualId: null, scriptSettingEvidence: [quote], evidence: [quote], occurrenceFacts: [quote],
            visualScope: { basis: 'observation', appliesTo: [quote], temporaryStates: [] } }]
        }] : [] };
    });
  const supervisor = createScreenplayPipelineSupervisor({ workspace,
    runEpisodeSession: input => input.phase === 'protagonists'
      ? protagonistFixture(input)
      : extractSession(input)
  });
  const project = await supervisor.createProject({ displayName: '第一季', screenplay: { filename: 's1.txt', buffer: Buffer.from('第一集\n第1场 室内\n小明身穿白衣。') } });
  const library = new SeriesAssetLibrary(workspace.workspaceRoot);
  const series = await library.create('测试系列');
  await workspace.configureSeriesAssets(project.projectId, { enabled: true, seriesId: series.seriesId, seasonNumber: 1 });
  await supervisor.start({ projectId: project.projectId });
  await assert.rejects(workspace.configureSeriesAssets(project.projectId, { enabled: false }), { code: 'PROJECT_TASK_BUSY' });
  await supervisor.runScheduler({ projectId: project.projectId, operationId: 'schedule-first' });
  const firstStatus = await supervisor.getStatus({ projectId: project.projectId });
  assert.ok(firstStatus.assetDirectory, JSON.stringify(firstStatus.categoryProgress));
  assert.equal(firstStatus.assetDirectory.committedEpisodes, 1);
  const review = await supervisor.startReview({ projectId: project.projectId });
  assert.equal(review.unresolvedCases.length, 0);
  assert.equal(review.draft.assets.length, 1);
  assert.match(review.draft.assets[0].assetName, /小明/u);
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
  const archived = await library.readSource(series.seriesId, firstStatus.sourceFingerprint);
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
