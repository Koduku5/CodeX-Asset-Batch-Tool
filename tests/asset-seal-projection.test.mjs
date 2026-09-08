import assert from 'node:assert/strict';
import test from 'node:test';

import {
  allocateFormalAssetPublication,
  sourceSeasonForIdentity,
  occurrenceFactsForCandidates
} from '../src/server/screenplay-pipeline/asset-seal-projection.mjs';

const evidence = (sceneIndex, startByte, text) => ({
  sceneIndex,
  sourceSpan: { startByte, endByte: startByte + Buffer.byteLength(text) },
  text
});

test('seal projection adds the first-appearance episode suffix and preserves normalized facts', () => {
  const candidates = [
    {
      episodeIndex: 3,
      occurrenceFacts: [evidence(7, 90, '林清雪转身看向门口。')]
    },
    {
      episodeIndex: 1,
      occurrenceFacts: [
        evidence(2, 30, '林清雪穿着白色校服走进林荫道。'),
        evidence(2, 30, '林清雪穿着白色校服走进林荫道。')
      ]
    }
  ];
  const occurrenceFacts = occurrenceFactsForCandidates(candidates);
  const publication = allocateFormalAssetPublication([{
    draftAssetId: 'draft-linqingxue',
    category: 'characters',
    assetName: '林清雪',
    candidateIds: ['candidate-ep3', 'candidate-ep1'],
    scriptSetting: '穿着白色校服',
    appearanceCount: 2,
    occurrenceFacts,
    firstEpisodeIndex: 1,
    sourceOrder: 1
  }]);

  const [asset] = publication.assets;
  assert.equal(asset.assetId, 'CHAR-001-EP1');
  assert.equal(Object.hasOwn(asset, 'firstEpisodeIndex'), false);
  assert.equal(Object.hasOwn(asset, 'occurrenceFacts'), false);
  assert.deepEqual(publication.occurrenceFacts, [
    {
      assetId: 'CHAR-001-EP1', episodeIndex: 1, sceneIndex: 2,
      text: '林清雪穿着白色校服走进林荫道。'
    },
    {
      assetId: 'CHAR-001-EP1', episodeIndex: 3, sceneIndex: 7,
      text: '林清雪转身看向门口。'
    }
  ]);
});

test('asset ordinals remain category-local while each ID keeps its own first episode', () => {
  const { assets } = allocateFormalAssetPublication([
    { category: 'characters', firstEpisodeIndex: 4, occurrenceFacts: [] },
    { category: 'props', firstEpisodeIndex: 2, occurrenceFacts: [] },
    { category: 'characters', firstEpisodeIndex: 6, occurrenceFacts: [] }
  ]);

  assert.deepEqual(assets.map(({ assetId }) => assetId), [
    'CHAR-001-EP4',
    'PROP-001-EP2',
    'CHAR-002-EP6'
  ]);
});

test('season-local position and episode are independent of the reused visual origin', () => {
  const visual = { visualId: 'visual-old', version: 1, entityId: 'entity-old',
    sourceSeasonNumber: 1, sourceAssetId: 'CHAR-001-EP1-S01' };
  const snapshot = { visuals: [visual], seasons: [] };
  const before = structuredClone(snapshot);
  const identity = { decision: 'reuse', visualId: visual.visualId, visualVersion: 1, entityId: visual.entityId };
  const plan = Array.from({ length: 50 }, (_, offset) => ({
    category: 'characters', firstEpisodeIndex: offset === 49 ? 30 : 1,
    sourceSeasonNumber: sourceSeasonForIdentity(offset === 49 ? identity : { decision: 'new' }, { seasonNumber: 2, snapshot }),
    sourceOrder: offset + 1, occurrenceFacts: [{ episodeIndex: offset === 49 ? 30 : 1, sceneIndex: 1, text: `出场 ${offset}` }]
  }));
  const result = allocateFormalAssetPublication(plan);
  assert.equal(result.assets[0].assetId, 'CHAR-001-EP1-S02');
  assert.equal(result.assets[49].assetId, 'CHAR-050-EP30-S01');
  assert.equal(result.occurrenceFacts[49].assetId, result.assets[49].assetId);
  assert.equal(result.occurrenceFacts[49].episodeIndex, 30);
  assert.equal(Object.hasOwn(result.assets[49], 'sourceSeasonNumber'), false);
  assert.deepEqual(snapshot, before, 'source identities and prior season IDs are never rewritten');
});

test('legacy series origins resolve through earliest visual usage, not a later reuse ID', () => {
  const identity = { decision: 'reuse', visualId: 'v', visualVersion: 1, entityId: 'e' };
  const snapshot = { visuals: [{ visualId: 'v', version: 1, entityId: 'e' }], seasons: [
    { seasonNumber: 3, assets: [{ visualId: 'v', assetId: 'CHAR-090-EP40-S01' }] },
    { seasonNumber: 1, assets: [{ visualId: 'v', assetId: 'legacy-external-id' }] }
  ] };
  assert.equal(sourceSeasonForIdentity(identity, { seasonNumber: 4, snapshot }), 1);
  assert.throws(() => sourceSeasonForIdentity(identity, { seasonNumber: 4, snapshot: { ...snapshot, seasons: [] } }), { code: 'SERIES_VISUAL_INVALID' });
  assert.throws(() => sourceSeasonForIdentity({ ...identity, visualVersion: 2 }, { seasonNumber: 4, snapshot }), { code: 'SERIES_VISUAL_INVALID' });
  assert.equal(sourceSeasonForIdentity({ decision: 'new' }, {}), null, 'ordinary projects retain their existing numbering convention');
});
