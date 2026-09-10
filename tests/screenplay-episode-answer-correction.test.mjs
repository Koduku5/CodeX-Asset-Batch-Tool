import assert from 'node:assert/strict';
import test from 'node:test';
import { episodeCandidateOutputSchema, CURRENT_EPISODE_SCHEMA_VERSION } from '../src/server/screenplay-pipeline/episode-candidate-schema.mjs';
import { episodeEvidenceTransport } from '../src/server/screenplay-pipeline/episode-evidence-transport.mjs';
import { episodeAnswerCorrection } from '../src/server/screenplay-pipeline/episode-answer-correction.mjs';
const fingerprint = 'a'.repeat(64);
const quote = { sceneIndex: 1, text: '甲穿蓝衣，乙拿起信。' };
const entity = name => ({ name, category: 'characters', subjectKind: 'individual', aliases: [], identityFacts: [],
  relationships: [], retrievalHints: [], evidence: [quote], visualForms: [{ proposedName: name, scriptSetting: '',
    visualDescription: '', scriptSettingEvidence: [], evidence: [], occurrenceFacts: [quote] }] });
const schemaFor = category => episodeCandidateOutputSchema({ episodeIndex: 1, category,
  sourceFingerprint: fingerprint, version: CURRENT_EPISODE_SCHEMA_VERSION });
const people = () => ({ episodeIndex: 1, category: 'people', sourceFingerprint: fingerprint,
  entities: [entity('甲'), entity('乙'), entity('聊天人')] });
const relationship = targetEntityIndex => ({ targetName: '乙', targetEntityIndex, relation: '同学', qualification: '自述', evidence: [quote] });
const change = (contract, schema, replacements = [], additions = [], removals = []) => {
  const field = schema.properties.entities ? 'entities' : 'narrativeEvents';
  const values = replacements.map(({ value }) => value).concat(additions);
  const encoded = episodeEvidenceTransport(schema).project({ [field]: values });
  return { baselineSha256: contract.baselineSha256, replacements: replacements.map((item, index) => ({
    index: item.index, value: encoded[field][index] })), additions: encoded[field].slice(replacements.length),
  removals, quoteTable: encoded.quoteTable };
};

test('one entity correction retains every untouched entity and source purpose without mutating the baseline or receipt', () => {
  const baseline = people(), original = structuredClone(baseline), schema = schemaFor('people');
  const contract = episodeAnswerCorrection(schema, baseline);
  const repaired = structuredClone(baseline.entities[1]);
  repaired.visualForms[0].scriptSetting = '乙拿起信';
  repaired.visualForms[0].scriptSettingEvidence = [quote];
  const receipt = change(contract, schema, [{ index: 2, value: repaired }]), oldReceipt = structuredClone(receipt);
  const output = contract.restore(receipt);
  assert.deepEqual(output, { ...original, entities: [original.entities[0], repaired, original.entities[2]] });
  assert.deepEqual(baseline, original);
  assert.deepEqual(receipt, oldReceipt);
  output.entities[0].name = 'cannot mutate frozen base';
  assert.deepEqual(contract.restore(receipt).entities[0], original.entities[0]);
});

test('explicit removal remaps surviving and appended people relationships against original slots', () => {
  const baseline = people(), schema = schemaFor('people');
  baseline.entities[0].relationships = [relationship(2)];
  const addition = entity('丙'); addition.relationships = [relationship(2)];
  const contract = episodeAnswerCorrection(schema, baseline);
  const output = contract.restore(change(contract, schema, [], [addition], [{ index: 3, reason: '原文只有聊天发言，没有本体出场' }]));
  assert.deepEqual(output.entities.map(value => value.name), ['甲', '乙', '丙']);
  assert.equal(output.entities[0].relationships[0].targetEntityIndex, 2);
  assert.equal(output.entities[2].relationships[0].targetEntityIndex, 2);
  const removeFirst = episodeAnswerCorrection(schema, baseline);
  const output2 = removeFirst.restore(change(removeFirst, schema, [], [addition], [{ index: 1, reason: '错误提取' }]));
  assert.deepEqual(output2.entities.map(value => value.name), ['乙', '聊天人', '丙']);
  assert.equal(output2.entities[2].relationships[0].targetEntityIndex, 1);
});

test('relationships to appended slots follow remapping and removed targets require explicit correction', () => {
  const baseline = people(), schema = schemaFor('people'), addition = entity('丙');
  baseline.entities[0].relationships = [relationship(3)];
  const contract = episodeAnswerCorrection(schema, baseline), removals = [{ index: 3, reason: '错误出场' }];
  assert.throws(() => contract.restore(change(contract, schema, [], [], removals)), { code: 'EPISODE_CORRECTION_TARGET_REMOVED' });
  const repaired = structuredClone(baseline.entities[0]); repaired.relationships = [relationship(4)];
  const output = contract.restore(change(contract, schema, [{ index: 1, value: repaired }], [addition], removals));
  assert.equal(output.entities[0].relationships[0].targetEntityIndex, 3);
  assert.deepEqual(baseline.entities[0].relationships, [relationship(3)]);
});

test('hash mismatch, duplicate or overlapping slots, invalid removals and unknown source IDs fail atomically', () => {
  const baseline = people(), before = structuredClone(baseline), schema = schemaFor('people');
  const contract = episodeAnswerCorrection(schema, baseline);
  assert.throws(() => contract.restore({ ...change(contract, schema), baselineSha256: 'b'.repeat(64) }), { code: 'EPISODE_CORRECTION_BASELINE_MISMATCH' });
  for (const receipt of [
    change(contract, schema, [{ index: 1, value: entity('甲') }, { index: 1, value: entity('甲') }]),
    change(contract, schema, [{ index: 1, value: entity('甲') }], [], [{ index: 1, reason: '冲突' }]),
    change(contract, schema, [], [], [{ index: 4, reason: '越界' }]),
    change(contract, schema, [], [], [{ index: 1, reason: ' ' }]),
    { ...change(contract, schema, [{ index: 1, value: entity('甲') }]), quoteTable: [] }
  ]) assert.throws(() => contract.restore(receipt));
  assert.deepEqual(baseline, before);
});

test('narrative correction preserves untouched events and supports explicit deletion and addition', () => {
  const schema = schemaFor('narrative'), event = summary => ({ summary, participants: [{ name: '甲', role: '行动者', evidence: [quote] }], evidence: [quote] });
  const baseline = { episodeIndex: 1, category: 'narrative', sourceFingerprint: fingerprint,
    narrativeEvents: [event('听到声音'), event('跑出门'), event('推测因果')] };
  const contract = episodeAnswerCorrection(schema, baseline);
  const output = contract.restore(change(contract, schema, [{ index: 2, value: event('甲跑出门') }],
    [event('发现来信')], [{ index: 3, reason: '原文没有支持因果' }]));
  assert.deepEqual(output.narrativeEvents, [baseline.narrativeEvents[0], event('甲跑出门'), event('发现来信')]);
});

test('candidate repair source disposition envelopes cannot use the ordinary correction transport', () => {
  const schema = schemaFor('people');
  assert.throws(() => episodeAnswerCorrection({ ...schema, properties: { ...schema.properties, sourceDispositions: { type: 'array' } } }, people()));
  assert.throws(() => episodeAnswerCorrection(schema, { ...people(), sourceDispositions: [] }));
});
