import assert from 'node:assert/strict';
import test from 'node:test';
import { workbenchQuote } from '../src/server/production-workbench-evidence.mjs';

const fixture = (text = '甲穿着红衣。') => ({
  document: { normalizedText: text, sourceFingerprint: 'a'.repeat(64),
    episodes: [{ episodeIndex: 1, scenes: [{ sceneIndex: 1,
      sourceSpan: { startByte: 0, endByte: Buffer.byteLength(text) } }] }] },
  quote: { episodeIndex: 1, sceneIndex: 1, text,
    sourceFingerprint: 'a'.repeat(64), sourceSpan: { startByte: 0, endByte: Buffer.byteLength(text) } }
});

test('repeated workbench reads recheck quote, fingerprint and scene limits', () => {
  const { document, quote } = fixture();
  const expected = workbenchQuote(document, quote);
  assert.ok(expected);
  assert.deepEqual(workbenchQuote(document, quote), expected);
  assert.equal(workbenchQuote(document, { ...quote, text: '甲穿着蓝衣。' }), null);
  assert.equal(workbenchQuote(document, { ...quote, sourceFingerprint: 'b'.repeat(64) }), null);
  assert.equal(workbenchQuote(document, { ...quote, sceneIndex: 2 }), null);
  document.episodes[0].scenes[0].sourceSpan.endByte--;
  assert.equal(workbenchQuote(document, quote), null);
});

test('source changes and alternating projects cannot reuse obsolete source bytes', () => {
  const first = fixture(), second = fixture('乙穿着蓝衣。');
  const expected = workbenchQuote(first.document, first.quote);
  assert.ok(workbenchQuote(second.document, second.quote));
  assert.equal(workbenchQuote(second.document, first.quote), null);
  assert.deepEqual(workbenchQuote(first.document, first.quote), expected);
  // Even if an upstream caller incorrectly retains the old fingerprint, the
  // current text must still be compared; a document object is not a revision.
  first.document.normalizedText = second.document.normalizedText;
  assert.equal(workbenchQuote(first.document, first.quote), null);
  assert.ok(workbenchQuote(first.document, second.quote));
  first.document.normalizedText = first.quote.text;
  assert.deepEqual(workbenchQuote(first.document, first.quote), expected);
});
