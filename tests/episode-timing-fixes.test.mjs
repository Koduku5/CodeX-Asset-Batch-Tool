import test from 'node:test';
import assert from 'node:assert/strict';
import Ajv2020 from 'ajv/dist/2020.js';
import { episodeCandidateOutputSchema } from '../src/server/screenplay-pipeline/episode-candidate-schema.mjs';
import { directedCorrectionContext, applyDirectedCorrection } from '../src/server/screenplay-pipeline/episode-directed-correction.mjs';
import { quoteExchangeSchema, expandQuoteExchange, compactReviewQuotes } from '../src/server/screenplay-pipeline/episode-quote-exchange.mjs';
import { runHostEpisodeSession } from '../src/server/screenplay-pipeline/host-episode-session.mjs';
import { prefetchEpisodeDirectory } from '../src/server/screenplay-pipeline/episode-directory-context.mjs';

const quote = { sceneIndex: 1, text: '屏幕显示林清雪头像、林清雪与苏清月面板、聊天消息和照片。' };
const schema = episodeCandidateOutputSchema({ episodeIndex: 2, category: 'scene_props', sourceFingerprint: 'a'.repeat(64), version: 15 });
const entity = name => ({ name, category: 'props', aliases: [], existingEntityId: null, revision: null, evidence: [quote],
  visualForms: [{ proposedName: name, existingVisualId: null, scriptSetting: '', visualDescription: '',
    scriptSettingEvidence: [], evidence: [], occurrenceFacts: [quote],
    visualScope: [{ basis: 'observation', appliesTo: [quote], temporaryStates: [] },
      { basis: 'recollection', appliesTo: [quote], temporaryStates: [] }] }] });
const base = { episodeIndex: 2, category: 'scene_props', sourceFingerprint: 'a'.repeat(64), entities: [] };
const finding = { id: 'ep2-scene-props-interface-omission', paths: ['/entities/-'] };

test('the real multi-interface omission accepts separate bounded appends, not a forced combined asset', () => {
  const context = directedCorrectionContext(finding, base, schema);
  const correction = { findingId: finding.id, status: 'resolved', reason: '分别补齐', evidence: [quote],
    patches: ['林清雪头像', '林清雪面板', '苏清月面板', '聊天消息', '照片'].map(name => ({ path: '/entities/-', value: entity(name) })) };
  assert.equal(new Ajv2020({ strict: true }).compile(context.outputSchema)(correction), true);
  const compact = compactReviewQuotes(correction);
  const toRefs = value => Array.isArray(value) ? value.map(toRefs) : value && typeof value === 'object'
    ? Object.hasOwn(value, 'quoteRef') ? value.quoteRef : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toRefs(item)])) : value;
  assert.deepEqual(expandQuoteExchange({ ...toRefs(compact.results), quotePool: compact.quotePool }, context.outputSchema), correction);
  const result = applyDirectedCorrection(base, schema, finding, correction);
  assert.equal(result.entities.length, 5);
  assert.equal(new Ajv2020({ strict: true }).compile(schema)(result), true);
  assert.deepEqual(base.entities, []);
  assert.throws(() => applyDirectedCorrection(base, schema, finding, { ...correction, patches: [correction.patches[0], correction.patches[0]] }), /重复追加/);
  assert.throws(() => applyDirectedCorrection(base, schema, finding, { ...correction, patches: Array.from({ length: 21 }, (_, i) => ({ path: '/entities/-', value: entity(String(i)) })) }), /越界/);
  const replace = { ...finding, paths: ['/entities/0/name'] };
  assert.throws(() => applyDirectedCorrection(result, schema, replace, { ...correction, patches: [
    { path: '/entities/0/name', value: '甲' }, { path: '/entities/0/name', value: '乙' }
  ] }), /重复/);
});

test('quote transport roundtrips every evidence purpose and both visual scopes; invalid references fail', () => {
  const original = { ...base, entities: [entity('头像')] };
  const compact = compactReviewQuotes(original);
  const refsToNumbers = value => Array.isArray(value) ? value.map(refsToNumbers)
    : value && typeof value === 'object' ? Object.hasOwn(value, 'quoteRef') ? value.quoteRef
      : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, refsToNumbers(item)])) : value;
  const wire = { ...refsToNumbers(compact.results), quotePool: compact.quotePool };
  assert.equal(wire.quotePool.length, 1);
  assert.equal(new Ajv2020({ strict: true }).compile(quoteExchangeSchema(schema))(wire), true);
  assert.deepEqual(expandQuoteExchange(wire, schema), original);
  assert.ok(JSON.stringify(wire).length < JSON.stringify(original).length);
  wire.entities[0].evidence[0] = 100;
  assert.throws(() => expandQuoteExchange(wire, schema), /编号不存在/);
});

test('production host stores compact receipts and replays without dispatch; callers receive expanded facts', async () => {
  const requests = {};
  let calls = 0;
  const invocation = { episode: { text: quote.text }, directory: null, phase: 'extract', session: { requests },
    tasks: [{ category: 'scene_props', execute: true, attempt: 1, prompt: '提取', outputSchema: schema }],
    authorizeDispatch: async () => {}, recordInvocationIdentity: async () => {}, onChildResult: async () => {},
    recordRequest: async (key, value) => { requests[key] = structuredClone(value); } };
  const runTurn = async ({ outputSchema }) => {
    calls++;
    assert.ok(outputSchema.properties.quotePool);
    return Object.freeze({ threadId: 'thread', turnId: 'turn', toolCalls: [], output: { ...base, entities: [], directoryRequest: null, quotePool: [] } });
  };
  const first = await runHostEpisodeSession({ invocation, runTurn });
  const replay = await runHostEpisodeSession({ invocation, runTurn });
  assert.deepEqual(first, replay);
  assert.equal(calls, 1);
  assert.deepEqual(first.results[0].output, base);
  assert.deepEqual(requests['scene_props:0'].response.output.quotePool, []);
});

test('prefetch retrieves evidence by source name without making identity decisions or hiding index coverage', () => {
  const directory = { entities: [{ entityId: 'cafe', category: 'scenes', name: '女仆咖啡厅', aliases: [{ name: '咖啡厅' }],
    identityFacts: [], relationships: [], evidence: [quote] }], visuals: [{ visualId: 'interior', entityId: 'cafe', label: '内景', visualDescription: '奢华', evidence: [quote] }] };
  const pages = prefetchEpisodeDirectory(directory, { text: '女仆咖啡厅里。' });
  assert.equal(pages[0].coverage, 'requested_entities');
  assert.deepEqual(pages[0].visuals[0].evidence, [quote]);
  assert.equal(directory.entities[0].redirectTo, undefined);
  assert.deepEqual(prefetchEpisodeDirectory(directory, { text: '其他地方' }), []);
});

test('host repairs only allowed visual fields and replays the durable patch without repeating extraction', async () => {
  const output = { ...base, entities: [entity('甲'), entity('乙')] };
  output.entities[0].visualForms[0].visualDescription = '没有依据的外观';
  const requests = {};
  const invocation = { phase: 'extract', episode: { text: quote.text }, session: { requests },
    tasks: [{ category: 'scene_props', execute: true, attempt: 2, prompt: '联合判断场景道具', outputSchema: schema,
      repair: { output, paths: ['/entities/0/visualForms/0/visualDescription'], message: '外观缺乏证据', sourceIdentity: { threadId: 'original', turnId: 'one' } } }],
    authorizeDispatch: async () => {}, recordInvocationIdentity: async () => {}, onChildResult: async () => {},
    recordRequest: async (key, value) => { requests[key] = structuredClone(value); } };
  let calls = 0;
  const runTurn = async ({ outputSchema, taskData }) => {
    calls++;
    assert.equal(outputSchema.properties.entities, undefined, 'model cannot regenerate entity arrays');
    assert.equal(taskData.results.forms.length, 1);
    assert.equal(taskData.results.forms[0].entityName, '甲');
    return { threadId: 'repair', turnId: 'two', toolCalls: [], output: {
      findingId: 'scene_props-validation', status: 'resolved', reason: '删除没有原文的外观', evidence: [0],
      patches: [{ path: '/entities/0/visualForms/0/visualDescription', value: '' }], quotePool: [quote] } };
  };
  const first = await runHostEpisodeSession({ invocation, runTurn });
  assert.deepEqual(await runHostEpisodeSession({ invocation, runTurn }), first);
  assert.equal(calls, 1);
  assert.deepEqual(first.results[0].output.entities[1], output.entities[1]);
  assert.deepEqual(first.results[0].output.entities[0].visualForms[0].occurrenceFacts, output.entities[0].visualForms[0].occurrenceFacts);
  assert.equal(first.results[0].output.entities[0].visualForms[0].visualDescription, '');
  assert.equal(output.entities[0].visualForms[0].visualDescription, '没有依据的外观');
  assert.ok(requests['scene_props:repair'].response.output.patches);
});

test('combined directory cursor and details request returns both without another model round', async () => {
  const entities = Array.from({ length: 45 }, (_, i) => ({ entityId: `entity-${i}`, category: 'props', name: `物件${i}`,
    aliases: [], identityFacts: [], relationships: [], evidence: [quote] }));
  const requests = {};
  const invocation = { phase: 'extract', episode: { text: '不含现有名称' }, directory: { entities, visuals: [] }, session: { requests },
    tasks: [{ category: 'scene_props', execute: true, attempt: 1, prompt: '提取', outputSchema: schema }],
    authorizeDispatch: async () => {}, recordInvocationIdentity: async () => {}, onChildResult: async () => {},
    recordRequest: async (key, value) => { requests[key] = value; } };
  let calls = 0;
  const response = await runHostEpisodeSession({ invocation, runTurn: async ({ taskData }) => {
    calls++;
    if (calls === 1) return { threadId: 'lookup', turnId: 'one', toolCalls: [], output: { ...base, entities: [], quotePool: [],
      directoryRequest: { cursor: '40', entityIds: ['entity-2'] } } };
    assert.equal(taskData.directory.entities[0].entityId, 'entity-40');
    assert.equal(taskData.directory.nextCursor, null);
    assert.ok(taskData.readPages.some(page => page.coverage === 'requested_entities' && page.entities[0].entityId === 'entity-2'));
    return { threadId: 'answer', turnId: 'two', toolCalls: [], output: { ...base, quotePool: [], directoryRequest: null } };
  } });
  assert.equal(calls, 2);
  assert.deepEqual(response.results[0].output, base);
});

test('unread category index blocks treating a first-page miss as a new asset', async () => {
  const entities = Array.from({ length: 201 }, (_, i) => ({ entityId: `entity-${i}`, category: 'props', name: `物件${i}`,
    aliases: [], identityFacts: [], relationships: [], evidence: [] }));
  const invocation = { phase: 'extract', episode: { text: '本集正文' }, directory: { entities, visuals: [] }, session: { requests: {} },
    tasks: [{ category: 'scene_props', execute: true, attempt: 1, prompt: '提取', outputSchema: schema }],
    authorizeDispatch: async () => {}, recordInvocationIdentity: async () => {}, onChildResult: async () => {},
    recordRequest: async () => {} };
  let calls = 0;
  await runHostEpisodeSession({ invocation, runTurn: async ({ prompt, taskData }) => {
    calls++;
    if (calls === 1) {
      assert.equal(taskData.directory.truncated, true);
      assert.equal(taskData.directory.nextCursor, '200');
      assert.match(prompt, /首屏未命中绝不能直接新建/);
      return { threadId: 'lookup', turnId: 'one', toolCalls: [], output: { ...base, entities: [], quotePool: [],
        directoryRequest: { cursor: taskData.directory.nextCursor, entityIds: [] } } };
    }
    assert.equal(taskData.directory.truncated, false);
    assert.equal(taskData.directory.entities[0].entityId, 'entity-200');
    return { threadId: 'answer', turnId: 'two', toolCalls: [], output: { ...base, entities: [], quotePool: [], directoryRequest: null } };
  } });
  assert.equal(calls, 2);
});
