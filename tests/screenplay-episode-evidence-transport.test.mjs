import assert from 'node:assert/strict';
import test from 'node:test';
import { episodeEvidenceTransport } from '../src/server/screenplay-pipeline/episode-evidence-transport.mjs';
import { episodeCandidateOutputSchema, CURRENT_EPISODE_SCHEMA_VERSION } from '../src/server/screenplay-pipeline/episode-candidate-schema.mjs';

const domainSchema = episodeCandidateOutputSchema({ episodeIndex: 1, category: 'people', sourceFingerprint: 'a'.repeat(64),
  version: CURRENT_EPISODE_SCHEMA_VERSION });

const visualAnswer = (visual) => ({ entities: [{ evidence: [], visualForms: [visual] }] });

test('live EP2 people can bind natural exact phrases directly to their complete context without short-quote IDs', () => {
  const contract = episodeEvidenceTransport(domainSchema);
  const quote = { sceneIndex: 5, text: '陆沉（画外音）：林清雪，江大新生校花，家里贼有钱，长得清冷绝艳，是无数男生晚上的梦中素材。' };
  const answer = visualAnswer({ evidence: [], occurrenceFacts: ['Q1'], sourceSelections: [
    { contextRef: 'Q1', text: '江大新生校花', purpose: 'setting' },
    { contextRef: 'Q1', text: '长得清冷绝艳', purpose: 'both' }
  ] });
  answer.quoteTable = [{ id: 'Q1', ...quote }];
  const restored = contract.restore(answer).entities[0].visualForms[0];
  assert.equal(restored.scriptSetting, '江大新生校花\n长得清冷绝艳');
  assert.equal(restored.visualDescription, '长得清冷绝艳');
  assert.deepEqual(restored.scriptSettingEvidence, [quote]);
  assert.deepEqual(restored.evidence, [quote]);
});

test('live EP2 scene selection owns its purpose context once and cannot substitute the introductory action', () => {
  const contract = episodeEvidenceTransport(domainSchema);
  const context = { sceneIndex: 6, text: '面板：【姓名：林清雪，颜值：94，身材：93】\n【特长：S级植物亲和、A级烹饪、A级管理能力】' };
  const answer = visualAnswer({ evidence: [], occurrenceFacts: ['Qintro'], sourceSelections: [
    { contextRef: 'Qcontent', text: 'S级植物亲和、A级烹饪、A级管理能力', purpose: 'setting' }
  ] });
  answer.quoteTable = [{ id: 'Qintro', sceneIndex: 6, text: '△陆沉点击林清雪的头像，下一刻，有关林清雪的属性面板信息弹出。' },
    { id: 'Qcontent', ...context }];
  const restored = contract.restore(answer).entities[0].visualForms[0];
  assert.deepEqual(restored.scriptSettingEvidence, [context]);
  assert.deepEqual(restored.evidence, []);
  answer.entities[0].visualForms[0].sourceSelections[0].contextRef = 'Qintro';
  assert.throws(() => contract.restore(answer), { code: 'EPISODE_EVIDENCE_REFERENCE_INVALID' });
});

test('source selections preserve qualifications and domain roundtrip without parallel setting assignments', () => {
  const contract = episodeEvidenceTransport(domainSchema);
  const context = { sceneIndex: 1, text: '传闻她不是护士，而是穿白大褂的演员。' };
  const original = visualAnswer({ scriptSetting: '不是护士，而是穿白大褂的演员',
    visualDescription: '穿白大褂', scriptSettingEvidence: [context], evidence: [context], occurrenceFacts: [context] });
  const encoded = contract.project(original);
  const visual = encoded.entities[0].visualForms[0];
  assert.ok(Array.isArray(visual.sourceSelections));
  for (const field of ['scriptSetting', 'visualDescription', 'scriptSettingEvidence']) assert.equal(Object.hasOwn(visual, field), false);
  const restored = contract.restore(encoded);
  assert.deepEqual(restored, original);
  assert.equal(restored.entities[0].visualForms[0].scriptSettingEvidence[0].text, context.text);
  for (const mutate of [
    answer => { answer.entities[0].visualForms[0].sourceSelections[0].contextRef = 'Qmissing'; },
    answer => { answer.entities[0].visualForms[0].sourceSelections[0].contextRef = context.text; },
    answer => { answer.entities[0].visualForms[0].sourceSelections[0].text = '她是护士'; },
    answer => { answer.entities[0].visualForms[0].sourceSelections[0].purpose = 'identity'; },
    answer => { answer.entities[0].visualForms[0].scriptSetting = ['Q1']; }
  ]) {
    const invalid = structuredClone(encoded);
    mutate(invalid);
    assert.throws(() => contract.restore(invalid), { code: 'EPISODE_EVIDENCE_REFERENCE_INVALID' });
  }
});

test('v2 parallel selections are rejected and repeated spellings retain the explicitly selected source scene', () => {
  const contract = episodeEvidenceTransport(domainSchema);
  const answer = visualAnswer({ scriptSetting: ['Q1'], visualDescription: ['Q2'],
    scriptSettingEvidence: ['Q3'], evidence: ['Q3'], occurrenceFacts: ['Q3'] });
  answer.quoteTable = [{ id: 'Q1', sceneIndex: 1, text: '红衣' },
    { id: 'Q2', sceneIndex: 2, text: '红衣' }, { id: 'Q3', sceneIndex: 1, text: '她穿着红衣。' }];
  assert.throws(() => contract.restore(answer), { code: 'EPISODE_EVIDENCE_REFERENCE_INVALID' });
  answer.entities[0].visualForms[0] = { evidence: [], occurrenceFacts: ['Q3'],
    sourceSelections: [{ contextRef: 'Q2', text: '红衣', purpose: 'visual' }] };
  const restored = contract.restore(answer).entities[0].visualForms[0];
  assert.deepEqual(restored.evidence, [{ sceneIndex: 2, text: '红衣' }]);
  assert.deepEqual(restored.scriptSettingEvidence, []);
});

test('empty settings use empty selections and a nonliteral projection cannot manufacture punctuation', () => {
  const contract = episodeEvidenceTransport(domainSchema);
  const quote = { sceneIndex: 13, text: '△苏清月看着陌生房间，简陋的木板墙、一张硬木床、一条毯子。' };
  const answer = visualAnswer({ scriptSetting: '', visualDescription: '',
    scriptSettingEvidence: [], evidence: [], occurrenceFacts: [quote] });
  const encoded = contract.project(answer);
  assert.deepEqual(encoded.entities[0].visualForms[0].sourceSelections, []);
  assert.deepEqual(contract.restore(encoded), answer);
  answer.entities[0].visualForms[0].scriptSetting = '简陋的木板墙、一张硬木床。';
  answer.entities[0].visualForms[0].scriptSettingEvidence = [quote];
  assert.throws(() => contract.project(answer), { code: 'EPISODE_EVIDENCE_REFERENCE_INVALID' });
});

test('context-only settings retain extra evidence order and duplicates while visual counterevidence is not replaced', () => {
  const contract = episodeEvidenceTransport(domainSchema);
  const first = { sceneIndex: 1, text: '她在梦中穿着红衣。' }, second = { sceneIndex: 2, text: '醒来后她并未穿红衣。' };
  const original = visualAnswer({ scriptSetting: '穿着红衣', visualDescription: '穿着红衣',
    scriptSettingEvidence: [second, first, second], evidence: [second, second, first], occurrenceFacts: [first] });
  const encoded = contract.project(original);
  assert.deepEqual(contract.restore(encoded), original);
  const wireVisual = encoded.entities[0].visualForms[0];
  assert.equal(wireVisual.sourceSelections.filter(selection => selection.text === '').length, 3);
  wireVisual.evidence = wireVisual.evidence.filter(id => encoded.quoteTable.find(quote => quote.id === id).sceneIndex === 2);
  const restored = contract.restore(encoded).entities[0].visualForms[0];
  assert.deepEqual(restored.evidence, [second, second, first]);
  assert.deepEqual(restored.scriptSettingEvidence, original.entities[0].visualForms[0].scriptSettingEvidence);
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
    occurrenceFacts: ['Q17', quote.text], sourceSelections: [] }] }], quoteTable: [{ id: 'Q16', ...quote }, { id: 'Q17', ...quote }] };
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
