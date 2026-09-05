import assert from 'node:assert/strict';
import test from 'node:test';

import {
  allocateFormalAssetPublication,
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
