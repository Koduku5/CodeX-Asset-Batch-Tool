import test from 'node:test';
import assert from 'node:assert/strict';
import { runHostEpisodeSession } from '../src/server/screenplay-pipeline/host-episode-session.mjs';
import { episodeCandidateOutputSchema } from '../src/server/screenplay-pipeline/episode-candidate-schema.mjs';
import Ajv2020 from 'ajv/dist/2020.js';
import { projectPropsOutput, restorePropsOutput, propsOutputExchangeSchema } from '../src/server/screenplay-pipeline/props-output-exchange.mjs';
import { compactReviewQuotes } from '../src/server/screenplay-pipeline/episode-quote-exchange.mjs';
import { expandSourceQuoteExchange } from '../src/server/screenplay-pipeline/episode-source-quotes.mjs';

test('changing the wire protocol cannot turn an unknown old request into a retryable fresh extraction', async () => {
  let calls = 0;
  const invocation = { phase: 'extract', episode: { text: '原文' }, session: { requests: { 'props:0': {
    attempt: 1, inputHash: 'old-protocol-hash', status: 'outcome_unknown', threadId: 'old', turnId: 'one'
  } } }, tasks: [{ category: 'props', execute: true, attempt: 1, prompt: '提取', outputSchema: episodeCandidateOutputSchema({ episodeIndex: 1,
    category: 'props', sourceFingerprint: 'f'.repeat(64), version: 16 }) }],
    authorizeDispatch: async () => {}, recordInvocationIdentity: async () => {}, onChildResult: async () => {}, recordRequest: async () => {} };
  await assert.rejects(runHostEpisodeSession({ invocation, runTurn: async () => { calls++; } }),
    { code: 'SCREENPLAY_RULES_CHANGED', outcomeUnknown: true, threadId: 'old', turnId: 'one' });
  assert.equal(calls, 0);
});

for (const category of ['props', 'people', 'scenes', 'creatures']) test(`${category} output templates roundtrip all exceptions, evidence purposes, revisions and noncontiguous scopes exactly`, () => {
  const quote = { sceneIndex: 1, text: '杯子有蓝色杯身。' }, later = { sceneIndex: 1, text: '他再次拿起杯子。' };
  const base = { proposedName: '杯子', existingVisualId: null, occurrenceFacts: [quote, later], visualDescription: quote.text,
    scriptSetting: quote.text, evidence: [quote], scriptSettingEvidence: [quote], visualScope: { basis: 'observation', appliesTo: [quote, later], temporaryStates: [] } };
  const schema = episodeCandidateOutputSchema({ episodeIndex: 1, category, sourceFingerprint: 'f'.repeat(64), version: 16 });
  const output = { episodeIndex: 1, category, sourceFingerprint: 'f'.repeat(64), entities: [{ name: '杯子', existingEntityId: null,
    ...(category === 'people' ? { category: 'characters', subjectKind: 'individual',
      identityFacts: [{ statement: '管家', qualification: '自称，曾任', existingFactId: 'fact-original', evidence: [quote] }],
      relationships: [{ targetName: '主人', targetEntityIndex: null, relation: '受雇于', qualification: '回忆中',
        existingFactId: 'relation-original', existingTargetEntityId: 'entity-master', evidence: [later] }] } : {}),
    aliases: [{ name: '蓝杯', evidence: [quote] }], revision: { canonicalName: '杯子', mergeEntityIds: [], moveCandidateIds: [], evidence: [quote] }, evidence: [later],
    visualForms: [base, { ...base, proposedName: '回忆中的杯子', scriptSetting: '', scriptSettingEvidence: [], visualDescription: '蓝色杯身',
      visualScope: [{ basis: 'recollection', appliesTo: [quote], temporaryStates: [{ state: '杯身湿润', evidence: [quote] }] },
        { basis: 'uncertain', appliesTo: [later], temporaryStates: [] }] }] }] };
  const projected = projectPropsOutput(output);
  assert.ok(Array.isArray(projected.entities[0].visualForms[0].details.visualDescription));
  assert.equal(projected.entities[0].visualForms[0].details.scriptSetting, null);
  assert.deepEqual(restorePropsOutput(projected), output);
  const compact = compactReviewQuotes(projected);
  const refs = value => Array.isArray(value) ? value.map(refs) : value && typeof value === 'object'
    ? Object.hasOwn(value, 'quoteRef') ? value.quoteRef : Object.fromEntries(Object.entries(value).map(([key, v]) => [key, refs(v)])) : value;
  const wire = { ...refs(compact.results), quotePool: compact.quotePool };
  const expanded = expandSourceQuoteExchange(wire, propsOutputExchangeSchema(schema), []);
  assert.deepEqual(restorePropsOutput(expanded), output);
  const validate = new Ajv2020({ strict: true }).compile(propsOutputExchangeSchema(schema));
  assert.equal(validate(projected), true, JSON.stringify(validate.errors));
  const missing = structuredClone(projected);
  delete missing.entities[0].visualForms[0].details;
  assert.equal(validate(missing), false, 'missing details cannot silently mean empty facts');
  wire.entities[0].visualForms[0].details.visualDescription = [999];
  assert.throws(() => expandSourceQuoteExchange(wire, propsOutputExchangeSchema(schema), []), /编号不存在/);
});

test('source-index normalization also reaches description quote arrays nested beside string alternatives', () => {
  const schema = propsOutputExchangeSchema(episodeCandidateOutputSchema({ episodeIndex: 1, category: 'props', sourceFingerprint: 'f'.repeat(64), version: 16 }));
  const sourceQuotes = Array.from({ length: 14 }, (_, id) => ({ id, sceneIndex: 1, text: id === 13 ? '蓝色杯身' : `其他${id}` }));
  const wire = { episodeIndex: 1, category: 'props', sourceFingerprint: 'f'.repeat(64), quotePool: [13], entities: [{ name: '杯', existingEntityId: null,
    evidence: [0], details: null, visualForms: [{ proposedName: null, existingVisualId: null, occurrenceFacts: [0], details: {
      visualDescription: [13], scriptSetting: [13], evidence: [0], scriptSettingEvidence: null, visualScope: null
    } }] }] };
  const restored = restorePropsOutput(expandSourceQuoteExchange(wire, schema, sourceQuotes));
  assert.equal(restored.entities[0].visualForms[0].visualDescription, '蓝色杯身');
  assert.equal(restored.entities[0].visualForms[0].scriptSetting, '蓝色杯身');
});

for (const category of ['props', 'people', 'scenes', 'creatures']) test(`normal ${category} host accepts an explicit empty-detail template instead of repeating every empty visual field`, async () => {
  const requests = {}, quote = { sceneIndex: 1, text: '他拿起杯子。' };
  const invocation = { phase: 'extract', episode: { text: quote.text }, session: { requests },
    tasks: [{ category, execute: true, attempt: 1, prompt: '提取', outputSchema: episodeCandidateOutputSchema({ episodeIndex: 1,
      category, sourceFingerprint: 'f'.repeat(64), version: 16 }) }],
    authorizeDispatch: async () => {}, recordInvocationIdentity: async () => {}, onChildResult: async () => {},
    recordRequest: async (key, value) => { requests[key] = value; } };
  let calls = 0;
  const runTurn = async ({ outputSchema, prompt }) => {
    calls++;
    assert.match(prompt, /紧凑单行 JSON/u, 'do not spend output tokens pretty-printing machine-only receipts');
    assert.ok(outputSchema.properties.entities.items.properties.visualForms.items.properties.details,
      'normal empty props must not require all redundant fields in every model answer');
    if (category === 'people') for (const key of ['category', 'subjectKind', 'identityFacts', 'relationships']) {
      assert.ok(outputSchema.properties.entities.items.properties[key], `${key} must survive the shared schema`);
    }
    return { threadId: 't', turnId: 'one', toolCalls: [], output: { episodeIndex: 1, category, sourceFingerprint: 'f'.repeat(64),
      entities: [{ ...(category === 'people' ? { category: 'extras', subjectKind: 'group', identityFacts: [], relationships: [] } : {}), name: '杯子', existingEntityId: null, evidence: [0], details: null,
        visualForms: [{ proposedName: null, existingVisualId: null, occurrenceFacts: [0], details: null }] }],
      directoryRequest: null, quotePool: [quote] } };
  };
  const result = await runHostEpisodeSession({ invocation, runTurn });
  assert.equal(result.results[0].error, undefined);
  assert.deepEqual(result.results[0].output.entities, [{ ...(category === 'people' ? { category: 'extras', subjectKind: 'group', identityFacts: [], relationships: [] } : {}), name: '杯子', existingEntityId: null, aliases: [], revision: null, evidence: [quote],
    visualForms: [{ proposedName: '杯子', existingVisualId: null, occurrenceFacts: [quote], scriptSetting: '', visualDescription: '',
      scriptSettingEvidence: [], evidence: [], visualScope: { basis: 'observation', appliesTo: [quote], temporaryStates: [] } }] }]);
  assert.deepEqual(await runHostEpisodeSession({ invocation, runTurn }), result);
  assert.equal(calls, 1);
});
