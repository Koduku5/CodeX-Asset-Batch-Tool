import test from 'node:test';
import assert from 'node:assert/strict';
import { buildEpisodeAssetDirectory } from '../src/server/screenplay-pipeline/episode-asset-directory.mjs';
import { projectDirectoryReviewSource } from '../src/server/screenplay-pipeline/directory-review-source.mjs';
import { normalizeReviewAssets, normalizeReviewConflicts } from '../src/server/screenplay-pipeline/review-asset-normalization.mjs';
import { jsonSha256 } from '../src/server/screenplay-pipeline/episode-candidate-schema.mjs';
import { projectDirectoryVisual } from '../src/server/screenplay-pipeline/directory-visual-scope.mjs';

const candidate = (candidateId, sceneIndex) => ({
  candidateId,
  category: 'characters',
  episodeIndex: 1,
  proposedName: '默认形态',
  scriptSetting: '',
  visualDescription: '',
  keyEvidence: [],
  occurrenceFacts: [{ sceneIndex, sourceSpan: { startByte: sceneIndex, endByte: sceneIndex + 1 }, text: `陆沉出现在第${sceneIndex}场` }],
  visualScope: [{ basis: 'observation', appliesTo: [{ sceneIndex, sourceSpan: { startByte: sceneIndex, endByte: sceneIndex + 1 }, text: `陆沉出现在第${sceneIndex}场` }], temporaryStates: [] }],
  association: { entityId: null, visualId: null },
  entity: { localId: 'lu-chen', name: '陆沉', aliases: [], identityFacts: [], relationships: [], evidence: [] }
});

test('character names do not repeat the entity name inside the visual suffix', () => {
  for (const [proposedName, expected] of [['陆沉【校服】', '陆沉【校服】'], ['陆沉校服', '陆沉【校服】'],
    ['陆沉默认形态', '陆沉【默认形态】'], ['陆沉默认造型', '陆沉【默认形态】'], ['默认造型', '陆沉【默认形态】'],
    ['默认形态', '陆沉【默认形态】'], ['陆沉', '陆沉【默认形态】'], ['陆沉（厚重外套造型）', '陆沉【厚重外套】'],
    ['陆沉【陆沉【校服】】', '陆沉【校服】']]) {
    const directory = buildEpisodeAssetDirectory({ sourceFingerprint: 'screenplay', previousRevision: null, episodeIndex: 1,
      candidates: [{ ...candidate('CAND-1', 1), proposedName }], checkpoints: [], directedResults: [] });
    assert.equal(directory.visuals[0].assetName, expected);
  }
});

test('later clothing evidence supplements the default visual without renaming it or rewriting its source scope', () => {
  const first = buildEpisodeAssetDirectory({ sourceFingerprint: 'screenplay', previousRevision: null, episodeIndex: 1,
    candidates: [{ ...candidate('CAND-1', 1), proposedName: '陆沉默认造型' }], checkpoints: [] });
  const later = { ...candidate('CAND-2', 2), episodeIndex: 2, proposedName: '陆沉单薄卫衣造型', visualDescription: '单薄的卫衣',
    keyEvidence: [{ text: '陆沉穿着单薄的卫衣。' }], association: { entityId: first.entities[0].entityId, visualId: first.visuals[0].visualId } };
  const second = buildEpisodeAssetDirectory({ sourceFingerprint: 'screenplay', previousRevision: first.revision, episodeIndex: 2,
    candidates: [later], checkpoints: [] }, first);
  assert.equal(second.visuals[0].assetName, '陆沉【默认形态】');
  assert.equal(second.visuals.length, 1);
  assert.equal(second.visuals[0].visualDescription, '单薄的卫衣');
  assert.deepEqual(second.visuals[0].evidence, later.keyEvidence);
  assert.equal(second.visuals[0].visualId, first.visuals[0].visualId);
  assert.deepEqual(second.assertions, [...first.assertions, later]);
  assert.deepEqual(second.visuals[0].observations[0], first.visuals[0].observations[0]);
  assert.equal(first.visuals[0].assetName, '陆沉【默认形态】');
});

test('episode three damaged hoodie enriches episode one default; an explicit later change creates a separate visual', () => {
  const first = { ...candidate('CAND-1', 1), proposedName: '小明默认形态',
    entity: { ...candidate('CAND-1', 1).entity, localId: 'xiaoming', name: '小明' } };
  const build = (episodeIndex, candidates, previous = null) => buildEpisodeAssetDirectory({ episodeIndex, candidates,
    sourceFingerprint: 'source', previousRevision: previous?.revision ?? null, checkpoints: [] }, previous);
  let directory = build(1, [first]);
  const entityId = directory.entities[0].entityId, visualId = directory.visuals[0].visualId;
  directory = build(2, [], directory);
  const quote = { sceneIndex: 1, sourceSpan: { startByte: 100, endByte: 130 }, text: '小明的卫衣破损了。' };
  const later = { ...first, candidateId: 'CAND-3', episodeIndex: 3, proposedName: '小明卫衣造型',
    association: { entityId, visualId }, visualDescription: '卫衣', keyEvidence: [quote], occurrenceFacts: [quote],
    visualScope: [{ basis: 'late_description', appliesTo: [quote], temporaryStates: [{ state: '卫衣破损', evidence: [quote] }] }] };
  directory = build(3, [later], directory);
  assert.equal(directory.visuals.length, 1);
  assert.equal(directory.visuals[0].assetName, '小明【默认形态】');
  assert.equal(directory.visuals[0].visualId, visualId);
  assert.equal(directory.visuals[0].visualDescription, '卫衣');
  assert.deepEqual(directory.visuals[0].evidence, [quote]);
  assert.equal(projectDirectoryVisual(directory.visuals[0], { episodeIndex: 1, sourceSpan: first.occurrenceFacts[0].sourceSpan }).temporaryStates.length, 0);
  assert.equal(projectDirectoryVisual(directory.visuals[0], { episodeIndex: 3, sourceSpan: quote.sourceSpan }).temporaryStates[0].state, '卫衣破损');
  const change = { ...quote, sourceSpan: { startByte: 200, endByte: 230 }, text: '小明脱下卫衣，换上铠甲。' };
  directory = build(4, [{ ...later, candidateId: 'CAND-4', episodeIndex: 4, proposedName: '铠甲',
    association: { entityId, visualId: null }, visualDescription: '铠甲', keyEvidence: [change], occurrenceFacts: [change],
    visualScope: [{ basis: 'explicit_change', appliesTo: [change], temporaryStates: [] }] }], directory);
  assert.deepEqual(directory.visuals.map(v => v.assetName), ['小明【默认形态】', '小明【铠甲】']);
  assert.equal(directory.visuals[0].visualId, visualId);
});

test('legacy directory hash remains valid while review names are corrected; frozen series names are untouched', () => {
  const input = { sourceFingerprint: 'screenplay', previousRevision: null, episodeIndex: 1,
    candidates: [{ ...candidate('CAND-1', 1), proposedName: '陆沉默认造型' }], checkpoints: [] };
  const legacy = buildEpisodeAssetDirectory(input, null, null, { namingVersion: 1 });
  const before = structuredClone(legacy);
  assert.equal(legacy.visuals[0].assetName, '陆沉【陆沉默认造型】');
  assert.equal(projectDirectoryReviewSource(legacy).groups[0].assetName, '陆沉【默认形态】');
  assert.deepEqual(legacy, before);
  const { revision, ...data } = legacy;
  assert.equal(jsonSha256(data), revision);
  legacy.visuals[0].seriesVisual = { visualId: 'frozen', version: 1 };
  assert.equal(projectDirectoryReviewSource(legacy).groups[0].assetName, '陆沉【陆沉默认造型】');
});

test('normalizing two names cannot silently merge separately retained visual identities', () => {
  const directory = buildEpisodeAssetDirectory({ sourceFingerprint: 'screenplay', previousRevision: null, episodeIndex: 1,
    candidates: [{ ...candidate('CAND-1', 1), proposedName: '陆沉默认造型' },
      { ...candidate('CAND-2', 2), proposedName: '默认形态' }], checkpoints: [] });
  assert.equal(new Set(directory.visuals.map(v => v.visualId)).size, 2);
  const groups = projectDirectoryReviewSource(directory).groups;
  assert.equal(groups.length, 2);
  assert.ok(groups.every(group => group.assetName === '陆沉【默认形态】'));
});

test('review projection collapses same entity and same visual name without rewriting the directory hash', () => {
  const directory = buildEpisodeAssetDirectory({
    sourceFingerprint: 'screenplay', previousRevision: null, episodeIndex: 1,
    candidates: [candidate('CAND-1', 1), candidate('CAND-2', 2)],
    checkpoints: [], directedResults: []
  });

  assert.equal(directory.visuals.length, 2);
  const projected = projectDirectoryReviewSource(directory);
  assert.equal(projected.groups.length, 1);
  assert.deepEqual(projected.groups[0].candidateIds, ['CAND-1', 'CAND-2']);
  assert.equal(projected.groups[0].assetName, '陆沉【默认形态】');
  assert.equal(projected.directoryHash, directory.revision);
});

test('stale review rows with the same entity and visual name collapse without joining explicit splits', () => {
  const directory = { bindings: [{ candidateId: 'CAND-1', entityId: 'entity-lu' }, { candidateId: 'CAND-2', entityId: 'entity-lu' }] };
  const candidateById = new Map([
    ['CAND-1', { occurrenceFacts: [{ sourceSpan: { startByte: 1, endByte: 2 } }] }],
    ['CAND-2', { occurrenceFacts: [{ sourceSpan: { startByte: 3, endByte: 4 } }] }]
  ]);
  const duplicate = (draftAssetId, candidateId, occurrenceSelection) => ({ draftAssetId, category: 'characters', assetName: '陆沉【默认形态】', scriptSetting: '', candidateIds: [candidateId],
    identity: { identityCandidateId: 'CAND-1', entityId: '', visualId: '', visualVersion: 0, decision: 'new' },
    ...(occurrenceSelection ? { occurrenceSelection } : {}) });
  const collapsed = normalizeReviewAssets([duplicate('a', 'CAND-1', ['CAND-1:1:2']), duplicate('b', 'CAND-2')], directory, candidateById);
  assert.equal(collapsed.length, 1);
  assert.deepEqual(collapsed[0].candidateIds, ['CAND-1', 'CAND-2']);
  assert.deepEqual(collapsed[0].occurrenceSelection, ['CAND-1:1:2', 'CAND-2:3:4']);
  const explicit = normalizeReviewAssets([duplicate('a', 'CAND-1', ['CAND-1:1:2']), duplicate('b', 'CAND-2', ['CAND-2:3:4'])], directory, candidateById);
  assert.equal(explicit.length, 2);
});

test('stale local conflicts that point only at a merged row are removed', () => {
  const assets = [{ draftAssetId: 'merged', category: 'characters', assetName: '陆沉【默认形态】', candidateIds: ['CAND-1', 'CAND-2'] }];
  const stale = { caseId: 'stale', proposed: [
    { draftAssetId: 'old-a', candidateIds: ['CAND-1'] },
    { draftAssetId: 'old-b', candidateIds: ['CAND-2'] }
  ] };
  const live = { caseId: 'live', proposed: [
    { draftAssetId: 'merged', candidateIds: ['CAND-1'] },
    { draftAssetId: 'other', candidateIds: ['CAND-3'] }
  ] };
  const generatedSingle = { caseId: 'generated-single', reviewRationale: '后续目录与人工修改相交：candidateIds。已保留人工内容。', proposed: [
    { draftAssetId: 'old-c', candidateIds: ['CAND-1'] }
  ] };
  const genuineSingle = { caseId: 'genuine-single', reviewRationale: '需要人工确认', proposed: [
    { draftAssetId: 'old-c', candidateIds: ['CAND-1'] }
  ] };
  assert.deepEqual(normalizeReviewConflicts([stale, generatedSingle, genuineSingle, live], assets), [genuineSingle, live]);
});
