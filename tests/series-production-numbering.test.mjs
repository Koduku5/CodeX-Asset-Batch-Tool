import assert from 'node:assert/strict';
import test from 'node:test';
import { validateReviewedSeriesProduction } from '../src/server/series-production-reviewed-usage.mjs';
import { sourceSeasonForIdentity } from '../src/server/screenplay-pipeline/asset-seal-projection.mjs';

const fixture = () => {
  const binding = (assetId, visualVersion) => ({ assetId, entityId: 'person', visualId: 'uniform', visualVersion });
  const data = { visuals: [
    { visualId: 'uniform', entityId: 'person', version: 1 },
    { visualId: 'uniform', entityId: 'person', version: 2 }
  ], seasons: [
    { projectId: 's1', seasonNumber: 1, sealId: 'seal1', assets: [binding('CHAR-001-EP1-S01', 1)] },
    { projectId: 's2', seasonNumber: 2, sealId: 'seal2', assets: [binding('CHAR-003-EP10-S01', 2)] },
    { projectId: 's3', seasonNumber: 3, sealId: 'seal3', assets: [binding('CHAR-002-EP30-S01', 2)] }
  ] };
  const project = { projectId: 's3' };
  const usage = { sourceFingerprint: 'seal3', assets: [{
    assetId: 'CHAR-002-EP30-S01', historicalEntityId: 'person', visualId: 'uniform', decision: 'reuse',
    creationSource: { projectId: 's1' }, firstFormalBinding: { assetId: 'CHAR-001-EP1-S01' }
  }] };
  return { data, project, usage };
};

test('newer visual versions recover their original season rather than the version first-use season', () => {
  const { data, project, usage } = fixture();
  assert.equal(sourceSeasonForIdentity({ decision: 'reuse', entityId: 'person', visualId: 'uniform', visualVersion: 2 },
    { seasonNumber: 3, snapshot: data }), 1);
  const originalSeasons = structuredClone(data.seasons);
  const originalVersion = structuredClone(data.visuals[0]);
  validateReviewedSeriesProduction(data, project, usage);
  assert.deepEqual(data.visuals[1], { visualId: 'uniform', entityId: 'person', version: 2,
    sourceProjectId: 's1', sourceSeasonNumber: 1, sourceAssetId: 'CHAR-001-EP1-S01' });
  assert.deepEqual(data.seasons, originalSeasons);
  assert.deepEqual(data.visuals[0], originalVersion);
});

test('origin recovery does not weaken the current season visual-version check', () => {
  const { data, project, usage } = fixture();
  data.seasons[2].assets[0].visualVersion = 99;
  assert.throws(() => validateReviewedSeriesProduction(data, project, usage), { code: 'SERIES_PUBLICATION_MISMATCH' });
});

test('origin recovery cannot use another entity sharing a malformed visual identifier', () => {
  const { data, project, usage } = fixture();
  data.seasons[0].assets[0].entityId = 'someone-else';
  assert.throws(() => validateReviewedSeriesProduction(data, project, usage), { code: 'SERIES_PUBLICATION_MISMATCH' });
});
