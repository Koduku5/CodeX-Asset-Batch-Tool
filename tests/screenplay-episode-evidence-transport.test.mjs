import assert from 'node:assert/strict';
import test from 'node:test';
import { episodeEvidenceTransport } from '../src/server/screenplay-pipeline/episode-evidence-transport.mjs';
import { episodeCandidateOutputSchema, CURRENT_EPISODE_SCHEMA_VERSION } from '../src/server/screenplay-pipeline/episode-candidate-schema.mjs';

const domainSchema = episodeCandidateOutputSchema({ episodeIndex: 1, category: 'people', sourceFingerprint: 'a'.repeat(64),
  version: CURRENT_EPISODE_SCHEMA_VERSION });

const visualAnswer = (visual) => ({ entities: [{ evidence: [], visualForms: [visual] }] });

test('EP4-style selected settings are copied once and host-derived without swallowing their full context', () => {
  const contract = episodeEvidenceTransport(domainSchema);
  const quote = { sceneIndex: 13, text: '△苏清月看着陌生房间，简陋的木板墙、一张硬木床、一条毯子。' };
  const setting = '简陋的木板墙、一张硬木床';
  const original = visualAnswer({ proposedName: '一级破损庇护所内景', scriptSetting: setting,
    visualDescription: setting, scriptSettingEvidence: [quote], evidence: [quote], occurrenceFacts: [quote] });
  const encoded = contract.project(original);
  const visual = encoded.entities[0].visualForms[0];
  assert.ok(Array.isArray(visual.scriptSetting), 'the model must select source refs instead of copying setting text twice');
  assert.deepEqual(visual.scriptSetting, visual.visualDescription);
  assert.equal(encoded.quoteTable.filter(item => item.text === setting).length, 1);
  assert.equal(encoded.quoteTable.find(item => item.id === visual.scriptSetting[0]).text, setting);
  assert.deepEqual(contract.restore(encoded), original);
  assert.equal(original.entities[0].visualForms[0].scriptSettingEvidence[0].text, quote.text);
});

test('selected settings require their own same-scene purpose context and preserve the complete qualification', () => {
  const contract = episodeEvidenceTransport(domainSchema);
  const context = { sceneIndex: 1, text: '传闻她不是护士，而是穿白大褂的演员。' };
  const original = visualAnswer({ scriptSetting: '不是护士，而是穿白大褂的演员',
    visualDescription: '穿白大褂', scriptSettingEvidence: [context], evidence: [context], occurrenceFacts: [context] });
  const encoded = contract.project(original);
  const restored = contract.restore(encoded);
  assert.deepEqual(restored, original);
  assert.equal(restored.entities[0].visualForms[0].scriptSettingEvidence[0].text, context.text);
  for (const mutate of [
    answer => { answer.entities[0].visualForms[0].scriptSettingEvidence = []; },
    answer => { answer.entities[0].visualForms[0].evidence = []; },
    answer => { const ref = answer.entities[0].visualForms[0].visualDescription[0];
      answer.quoteTable.find(quote => quote.id === ref).sceneIndex = 2; },
    answer => { answer.entities[0].visualForms[0].scriptSetting = original.entities[0].visualForms[0].scriptSetting; }
  ]) {
    const invalid = structuredClone(encoded);
    mutate(invalid);
    assert.throws(() => contract.restore(invalid), { code: 'EPISODE_EVIDENCE_REFERENCE_INVALID' });
  }
});

test('a repeated spelling cannot borrow another scene or evidence purpose for selected visual text', () => {
  const contract = episodeEvidenceTransport(domainSchema);
  const answer = visualAnswer({ scriptSetting: ['Q1'], visualDescription: ['Q2'],
    scriptSettingEvidence: ['Q3'], evidence: ['Q3'], occurrenceFacts: ['Q3'] });
  answer.quoteTable = [{ id: 'Q1', sceneIndex: 1, text: '红衣' },
    { id: 'Q2', sceneIndex: 2, text: '红衣' }, { id: 'Q3', sceneIndex: 1, text: '她穿着红衣。' }];
  assert.throws(() => contract.restore(answer), { code: 'EPISODE_EVIDENCE_REFERENCE_INVALID' });
  answer.entities[0].visualForms[0].visualDescription = [];
  assert.equal(contract.restore(answer).entities[0].visualForms[0].scriptSetting, '红衣');
  answer.entities[0].visualForms[0].scriptSetting = ['她穿着红衣。'];
  assert.throws(() => contract.restore(answer), { code: 'EPISODE_EVIDENCE_REFERENCE_INVALID' });
});

test('empty settings use empty selections and a nonliteral projection cannot manufacture punctuation', () => {
  const contract = episodeEvidenceTransport(domainSchema);
  const quote = { sceneIndex: 13, text: '△苏清月看着陌生房间，简陋的木板墙、一张硬木床、一条毯子。' };
  const answer = visualAnswer({ scriptSetting: '', visualDescription: '',
    scriptSettingEvidence: [], evidence: [], occurrenceFacts: [quote] });
  const encoded = contract.project(answer);
  assert.deepEqual(encoded.entities[0].visualForms[0].scriptSetting, []);
  assert.deepEqual(contract.restore(encoded), answer);
  answer.entities[0].visualForms[0].scriptSetting = '简陋的木板墙、一张硬木床。';
  answer.entities[0].visualForms[0].scriptSettingEvidence = [quote];
  assert.throws(() => contract.project(answer), { code: 'EPISODE_EVIDENCE_REFERENCE_INVALID' });
});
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
