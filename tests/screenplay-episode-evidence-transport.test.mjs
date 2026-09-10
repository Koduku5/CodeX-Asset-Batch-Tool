import assert from 'node:assert/strict';
import test from 'node:test';
import { episodeEvidenceTransport } from '../src/server/screenplay-pipeline/episode-evidence-transport.mjs';
import { episodeCandidateOutputSchema, CURRENT_EPISODE_SCHEMA_VERSION } from '../src/server/screenplay-pipeline/episode-candidate-schema.mjs';

const domainSchema = episodeCandidateOutputSchema({ episodeIndex: 1, category: 'people', sourceFingerprint: 'a'.repeat(64),
  version: CURRENT_EPISODE_SCHEMA_VERSION });
test('one source quote can support separate purposes without duplicating its text in the child answer', () => {
  const contract = episodeEvidenceTransport(domainSchema);
  const quote = { sceneIndex: 1, text: '林舟不是林通。' };
  const original = { episodeIndex: 1, category: 'people', sourceFingerprint: 'a'.repeat(64), entities: [{
    name: '林舟', category: 'characters', subjectKind: 'individual', aliases: [{ name: '小舟', evidence: [quote] }],
    evidence: [quote], visualForms: [{ proposedName: '林舟', scriptSetting: '', visualDescription: '',
      scriptSettingEvidence: [], evidence: [], occurrenceFacts: [quote] }] }] };
  const encoded = contract.project(original);
  assert.equal(encoded.quoteTable.length, 1);
  assert.equal(encoded.entities[0].evidence[0], encoded.entities[0].visualForms[0].occurrenceFacts[0]);
  assert.deepEqual(contract.restore(encoded), original);
  assert.deepEqual(encoded.entities[0].visualForms[0].evidence, []);
  assert.equal(original.entities[0].evidence[0].text, quote.text);
});

test('the same quotation in different scenes keeps separate source references', () => {
  const contract = episodeEvidenceTransport(domainSchema);
  const payload = { entities: [{ evidence: [{ sceneIndex: 1, text: '他来了。' }, { sceneIndex: 2, text: '他来了。' }] }] };
  const encoded = contract.project(payload);
  assert.equal(encoded.quoteTable.length, 2);
  assert.deepEqual(contract.restore(encoded), payload);
});

test('equivalent IDs and a literal quote restore all purposes and canonicalize without mutating the original receipt', () => {
  const contract = episodeEvidenceTransport(domainSchema);
  const quote = { sceneIndex: 8, text: '手机传来震动，林通拿起手机一看，居然出现了新消息。' };
  const receipt = { entities: [{ evidence: ['Q16'], visualForms: [{ evidence: [],
    occurrenceFacts: ['Q17', quote.text] }] }], quoteTable: [{ id: 'Q16', ...quote }, { id: 'Q17', ...quote }] };
  const before = structuredClone(receipt);
  const restored = contract.restore(receipt);
  assert.deepEqual(restored.entities[0].evidence, [quote]);
  assert.deepEqual(restored.entities[0].visualForms[0].occurrenceFacts, [quote, quote]);
  assert.deepEqual(restored.entities[0].visualForms[0].evidence, []);
  const canonical = contract.project(restored);
  assert.equal(canonical.quoteTable.length, 1);
  assert.deepEqual(contract.restore(canonical), restored);
  assert.deepEqual(receipt, before);
});

test('duplicate or unknown quote IDs fail instead of borrowing another source', () => {
  const contract = episodeEvidenceTransport(domainSchema);
  assert.throws(() => contract.restore({ quoteTable: [{ id: 'Q1', sceneIndex: 1, text: '甲' },
    { id: 'Q1', sceneIndex: 2, text: '乙' }], entities: [] }), { code: 'EPISODE_EVIDENCE_REFERENCE_INVALID' });
  assert.throws(() => contract.restore({ quoteTable: [], entities: [{ evidence: ['Q9'] }] }),
    { code: 'EPISODE_EVIDENCE_REFERENCE_INVALID' });
});
