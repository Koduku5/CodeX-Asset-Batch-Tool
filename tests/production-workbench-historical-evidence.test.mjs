import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SeriesAssetLibrary } from '../src/server/series-assets.mjs';
import { createWorkbenchHistoricalEvidenceReader } from '../src/server/production-workbench-historical-evidence.mjs';
import { reviewedFormalReference } from '../src/server/gallery/modern-formal-identity.mjs';
import { validAssetIdentity } from '../src/server/screenplay-pipeline/asset-identity-contract.mjs';

test('historical comparison reads its own archived source and rejects altered text or byte positions', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-historical-review-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const library = new SeriesAssetLibrary(root);
  const series = await library.create('来源证据');
  const text = '老王穿灰色常服。';
  const span = { startByte: 0, endByte: Buffer.byteLength(text) };
  const fingerprint = 'a'.repeat(64);
  await library.archiveSource(series.seriesId, { sourceFingerprint: fingerprint, normalizedText: text,
    episodes: [{ episodeIndex: 1, scenes: [{ sceneIndex: 1, originalLabel: '街口', sourceSpan: span }] }] });
  const quote = { episodeIndex: 1, sceneIndex: 1, sourceSpan: span, text, sourceFingerprint: fingerprint };
  const frozen = { settings: { enabled: true, seriesId: series.seriesId }, snapshot: { evidence: { q: quote } } };
  const read = () => createWorkbenchHistoricalEvidenceReader(root, frozen)({ evidenceIds: ['q'] });
  assert.equal((await read()).occurrences[0].text, text);
  assert.equal((await read()).scriptEvidence[0].location, '来源剧本 · 第 1 集 · 街口');
  frozen.snapshot.evidence.q = { ...quote, text: '老王穿红色常服。' };
  assert.deepEqual((await read()).occurrences, []);
  assert.match((await read()).evidenceUnavailableReason, /无法核验/u);
  frozen.snapshot.evidence.q = quote;
  const path = join(await library.path(series.seriesId), 'sources', `${fingerprint}.json`);
  const archived = JSON.parse(await readFile(path, 'utf8'));
  await writeFile(path, JSON.stringify({ ...archived, normalizedText: '被篡改的原文' }));
  assert.deepEqual((await read()).occurrences, []);
});

test('explicit reference identity is an exact same-entity visual version, never an automatic substitute', () => {
  const identity = { identityCandidateId: 'candidate-1', entityId: 'entity-1', decision: 'new', visualId: '', visualVersion: 0,
    referenceVisualId: 'visual-1', referenceVisualVersion: 2 };
  const visual = { entityId: 'entity-1', visualId: 'visual-1', version: 2, isDefault: false };
  assert.equal(validAssetIdentity(identity), true);
  for (const value of [{ ...identity, decision: 'pending' }, { ...identity, referenceVisualVersion: 0 },
    { ...identity, referenceVisualId: '' }, { ...identity, entityId: '' }]) assert.equal(validAssetIdentity(value), false);
  assert.deepEqual(reviewedFormalReference(identity, { visuals: [visual] }), {
    referenceVisualId: 'visual-1', referenceVisualVersion: 2, referenceUnresolved: false });
  for (const changed of [{ ...visual, entityId: 'entity-2' }, { ...visual, version: 3 }, { ...visual, retired: true }]) {
    assert.deepEqual(reviewedFormalReference(identity, { visuals: [changed, { ...visual, visualId: 'default-2', isDefault: true }] }),
      { referenceVisualId: null, referenceUnresolved: true });
  }
});

test('modern default references use only the current assessment and never infer an old boolean flag', () => {
  const identity = { decision: 'new', entityId: 'entity-1' };
  const visual = { entityId: 'entity-1', visualId: 'visual-1', version: 1, isDefault: true };
  assert.deepEqual(reviewedFormalReference(identity, { visuals: [visual] }),
    { referenceVisualId: null, referenceUnresolved: true });
  for (const status of ['undetermined', 'non_default']) {
    assert.deepEqual(reviewedFormalReference(identity, { visuals: [{ ...visual, defaultAssessment: { status } }] }),
      { referenceVisualId: null, referenceUnresolved: true });
  }
  assert.deepEqual(reviewedFormalReference(identity, { visuals: [{ ...visual, isDefault: false,
    defaultAssessment: { status: 'default' } }] }), { referenceVisualId: 'visual-1', referenceUnresolved: false });
});
