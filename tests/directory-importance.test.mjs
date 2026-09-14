import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateDirectoryImportance } from '../src/server/screenplay-pipeline/directory-importance.mjs';
import { projectReviewedDraftOntoDirectory } from '../src/server/screenplay-pipeline/directory-reviewed-entities.mjs';
const directory = { revision: 'r', committedEpisodes: 10, entities: [{ entityId: 'hero' }, { entityId: 'other' }],
  visuals: ['daily', 'dress', 'side', 'unknown'].map((visualId, index) => ({ visualId,
    entityId: index < 2 ? 'hero' : 'other', category: 'characters', candidateIds: [visualId],
    occurrenceFacts: Array.from({ length: [10, 1, 8, 2][index] }, (_, episodeIndex) => ({ episodeIndex: episodeIndex + 1, sceneIndex: 1 })) })) };
test('entity appearances are deduplicated and a rare dress does not inherit the daily costume count', () => {
  const assessed = calculateDirectoryImportance(directory, { revision: 'p', status: 'assessed', selectedEntityIds: ['hero'], links: [
    { entityId: 'other', protagonistEntityId: 'hero', relation: 'occasional', evidenceIds: ['e'] }
  ] }, 10);
  assert.equal(assessed.entities.hero.episodeCount, 10);
  assert.equal(assessed.visuals.dress.computation.visualEpisodes, 1);
  assert.equal(assessed.visuals.daily.computation.visualEpisodes, 10);
  assert.equal(assessed.visuals.dress.level, 'core');
  assert.equal(assessed.visuals.side.level, 'important');
});
test('unknown relations stay unresolved and incomplete or small distributions never promote', () => {
  const p = { revision: 'p', status: 'assessed', selectedEntityIds: ['hero'], links: [] };
  assert.equal(calculateDirectoryImportance(directory, p, 10).visuals.side.status, 'needs_review');
  p.links.push({ entityId: 'other', protagonistEntityId: 'hero', relation: 'occasional', evidenceIds: ['e'] });
  assert.equal(calculateDirectoryImportance(directory, p, 20).visuals.side.level, 'general');
  assert.equal(calculateDirectoryImportance({ ...directory, visuals: directory.visuals.slice(0, 3) }, p, 10).visuals.side.level, 'general');
});

test('final importance projection retains human deletions while adding later episode assets', () => {
  const candidate = (id, name) => ({ candidateId: id, scriptSetting: name });
  const makeDirectory = (revision, values) => ({ revision, sourceFingerprint: 'screenplay', committedEpisodes: values.length,
    assertions: values.map(([id, name]) => candidate(id, name)), reviewCases: [],
    entities: values.map(([id, name]) => ({ entityId: `entity-${id}`, name })),
    bindings: values.map(([id]) => ({ candidateId: id, entityId: `entity-${id}` })),
    visuals: values.map(([id, name]) => ({ visualId: `visual-${id}`, entityId: `entity-${id}`,
      category: 'extras', assetName: name, candidateIds: [id] })) });
  const prior = makeDirectory('r1', [['wrong-extra', '错误群演'], ['hero', '主角']]);
  const current = makeDirectory('r2', [['wrong-extra', '错误群演'], ['hero', '主角'], ['scar', '疤脸']]);
  const draft = { sourceDirectory: { sourceFingerprint: 'screenplay', directoryHash: 'r1' },
    assets: [{ draftAssetId: 'draft-visual-hero', category: 'extras', assetName: '主角', scriptSetting: '主角',
      identity: { identityCandidateId: 'hero', entityId: '', visualId: '', visualVersion: 0, decision: 'new' }, candidateIds: ['hero'] }],
    deletedCandidateIds: ['wrong-extra'], deletedOccurrenceKeys: [], localConflicts: [] };
  const projected = projectReviewedDraftOntoDirectory(draft, prior, current);
  assert.deepEqual(projected.assets.map(asset => asset.assetName).sort(), ['主角', '疤脸【默认形态】']);
  assert.deepEqual(projected.deletedCandidateIds, ['wrong-extra']);
  assert.equal(projected.sourceDirectory.directoryHash, 'r2');
});
