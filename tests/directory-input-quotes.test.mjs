import assert from 'node:assert/strict';
import test from 'node:test';
import { compactDirectoryInputQuotes } from '../src/server/screenplay-pipeline/directory-input-quotes.mjs';

test('directory quote transport round trips exact evidence including distinct source spans', () => {
  const quote = { sceneIndex: 1, text: '历史原文及其必要限定'.repeat(30), sourceSpan: { startByte: 10, endByte: 900 } };
  const distinct = { ...quote, sourceSpan: { startByte: 1000, endByte: 1890 } };
  const input = { directory: { revision: 'r1', entities: [{ entityId: 'e1', evidence: [quote, distinct],
    identityFacts: [{ factId: 'f1', qualification: '曾任', evidence: [quote] }],
    relationships: [{ factId: 'r1', targetEntityId: 'e2', relation: '兄长', evidence: [distinct] }] }],
    visuals: [{ visualId: 'v1', entityId: 'e1', evidence: [quote] }] }, readPages: [] };
  const before = structuredClone(input);
  const compact = compactDirectoryInputQuotes(input);
  assert.equal(compact.directoryQuotes.length, 2);
  const expand = value => {
    if (value && Object.hasOwn(value, 'directoryQuoteRef')) return compact.directoryQuotes[value.directoryQuoteRef];
    if (Array.isArray(value)) return value.map(expand);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expand(item)]));
    return value;
  };
  const { directoryQuotes, ...body } = compact;
  assert.deepEqual(expand(body), before);
  assert.deepEqual(input, before);
  assert.ok(Buffer.byteLength(JSON.stringify(compact)) < Buffer.byteLength(JSON.stringify(input)) * 0.6);
});

test('unique directory evidence keeps the existing inline input', () => {
  const input = { directory: { entities: [{ evidence: [{ sceneIndex: 1, text: '唯一依据' }] }] }, readPages: [] };
  assert.deepEqual(compactDirectoryInputQuotes(input), input);
});
