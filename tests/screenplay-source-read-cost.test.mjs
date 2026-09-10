import assert from 'node:assert/strict';
import test from 'node:test';
import { createEpisodeJsonDocument } from '../src/server/screenplay-pipeline/episode-json-service.mjs';
import { episodeCandidateContext } from '../src/server/screenplay-pipeline/episode-candidate-schema.mjs';

test('reading all episodes and repeated evidence encodes one unchanged screenplay once', () => {
  // A synthetic scale fixture measures local work, not extraction quality.
  const texts = Array.from({ length: 60 }, (_, i) => `第${i + 1}集\n甲：你好。😀\n${'原文。'.repeat(400)}`);
  const normalizedText = texts.join('');
  let offset = 0;
  const episodes = texts.map((text, i) => {
    const startByte = offset; offset += Buffer.byteLength(text);
    const sourceSpan = { startByte, endByte: offset };
    return { episodeIndex: i + 1, sourceSpan, scenes: [{ sceneIndex: 1, sourceSpan }] };
  });
  const document = { normalizedText, sourceFingerprint: 'a'.repeat(64), sourceManifest: [] };
  const original = Buffer.from;
  let fullEncodings = 0;
  Buffer.from = function (value, ...args) {
    if (value === normalizedText) fullEncodings++;
    return original.call(this, value, ...args);
  };
  try {
    for (const episode of episodes) {
      const result = createEpisodeJsonDocument(document, episode);
      assert.equal(result.text, texts[episode.episodeIndex - 1]);
      assert.equal(result.scenes[0].text, result.text);
      assert.equal(episodeCandidateContext({ normalizedText, episode }).text, result.text);
    }
    assert.equal(fullEncodings, 1, 'status readers must not encode the whole screenplay per episode or evidence');
  } finally { Buffer.from = original; }
});

test('switching sources never reuses stale bytes and invalid UTF-8 boundaries still fail', () => {
  const episode = { sourceSpan: { startByte: 0, endByte: 3 } };
  for (const normalizedText of ['甲乙', '丙丁', '甲乙']) {
    assert.equal(episodeCandidateContext({ normalizedText, episode }).text, normalizedText[0]);
  }
  assert.throws(() => episodeCandidateContext({ normalizedText: '甲乙', episode: { sourceSpan: { startByte: 1, endByte: 3 } } }));
});
