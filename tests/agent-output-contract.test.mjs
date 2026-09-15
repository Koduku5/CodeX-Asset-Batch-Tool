import assert from 'node:assert/strict';
import test from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';
import { bindAgentOutput } from '../src/server/agent-output-contract.mjs';
import { classificationModelOutput, referenceModelOutput } from '../src/server/prompt-branch-classification/model-output.mjs';
import { episodeCandidateOutputSchema } from '../src/server/screenplay-pipeline/episode-candidate-schema.mjs';
import { mergeAgentOutputSchema } from '../src/server/screenplay-pipeline/first-merge-contracts.mjs';
import { createScreenplayCodexTurnPorts } from '../src/server/screenplay-codex-turn-ports.mjs';

test('candidate answer binds to its dispatched episode; a forged binding cannot reach the result', () => {
  const schema = episodeCandidateOutputSchema({
    episodeIndex: 30, category: 'characters', sourceFingerprint: 'a'.repeat(64), version: 8
  });
  const output = bindAgentOutput(schema, {
    constantFields: ['episodeIndex', 'category', 'sourceFingerprint']
  });
  assert.deepEqual(Object.keys(output.schema.properties), ['entities']);
  const result = output.restore({ entities: [] });
  assert.equal(new Ajv2020().compile(schema)(result), true);
  assert.equal(result.episodeIndex, 30);
  assert.throws(() => output.restore({ entities: [], episodeIndex: 1 }), /host-owned/);
  assert.deepEqual(output.project(result), { entities: [] });
  assert.ok(schema.properties.episodeIndex, 'the durable schema is unchanged');
});
test('merge bindings are restored per operation while candidate selection remains model-owned', () => {
  const invocation = { inputFingerprint: 'a'.repeat(64), rules: { fingerprint: 'b'.repeat(64) } };
  const schema = mergeAgentOutputSchema({ invocation,
    episodeCandidateResults: [{ candidates: [{ candidateId: 'candidate-1' }] }]
  });
  const output = bindAgentOutput(schema, { nestedConstantFields: ['inputFingerprint', 'rulesFingerprint'] });
  const value = { operations: [{ type: 'group', category: 'characters', candidateIds: ['candidate-1'],
    referenceCandidateId: 'candidate-1', reviewReasons: [] }] };
  assert.equal(new Ajv2020().compile(schema)(output.restore(value)), true);
  assert.deepEqual(output.schema.properties.operations.items.properties.candidateIds.items.enum, ['candidate-1']);
  assert.throws(() => output.restore({ operations: [{ ...value.operations[0], rulesFingerprint: 'forged' }] }), /host-owned/);
});

test('fixed slots preserve repeated field/marker locations without relying on response order', () => {
  const item = { key: '角色:CHAR-001', candidates: [{ id: 'night' }],
    placeholderPlan: [
      { field: 'Lighting', occurrence: 1, marker: '待填写' },
      { field: 'Lighting', occurrence: 2, marker: '待填写' }
    ] };
  const output = classificationModelOutput(item);
  const answer = { selectedConditionModuleIds: ['night'], placeholderValues: { slot_2: '冷色侧光', slot_1: '暖色主光' } };
  const result = output.restore(answer);
  assert.deepEqual(result.assignments, [{
    key: item.key, selectedConditionModuleIds: ['night'],
    placeholderValues: item.placeholderPlan.map((entry, i) => ({ ...entry, value: i ? '冷色侧光' : '暖色主光' }))
  }]);
  for (const invalid of [
    { ...answer, key: '别的资产' },
    { ...answer, selectedConditionModuleIds: ['unknown'] },
    { ...answer, placeholderValues: { slot_1: '缺第二项' } },
    { ...answer, placeholderValues: { ...answer.placeholderValues, slot_3: '多余项' } }
  ]) assert.throws(() => output.restore(invalid), { code: 'INVALID_CLASSIFICATION_RESULT' });
});

test('no-placeholder classification and visual observations have no model-authored status envelope', () => {
  const output = classificationModelOutput({ key: '资产', candidates: [], placeholderPlan: [] });
  assert.equal(output.restore({ selectedConditionModuleIds: [], placeholderValues: {} }).completed, true);
  const reference = referenceModelOutput();
  assert.deepEqual(Object.keys(reference.schema.properties), ['observations']);
  assert.equal(reference.restore({ observations: ['柔和侧光'] }).completed, true);
  assert.throws(() => reference.restore({ observations: ['侧光'], completed: true }));
});

test('wire metadata projection does not strip same-named semantic fields or union discriminators', () => {
  const schema = { type: 'object', additionalProperties: false, required: ['p', 'k', 's'], properties: {
    p: { type: 'string' }, k: { type: 'string', enum: ['wire-v3'] },
    s: { type: 'array', items: { type: 'object', required: ['k'], properties: {
      k: { type: 'string', enum: ['only-subject'] }
    } } }
  } };
  const output = bindAgentOutput(schema, { rootBindings: { p: 'packet-1' }, constantFields: ['k'] });
  assert.deepEqual(output.schema.properties.s, schema.properties.s);
  assert.deepEqual(output.restore({ s: [{ k: 'only-subject' }] }),
    { p: 'packet-1', k: 'wire-v3', s: [{ k: 'only-subject' }] });
});

test('the real screenplay port sends only semantic fields and returns the bound durable answer', async () => {
  const turn = { id: 'turn-1', status: 'completed', items: [{ type: 'agentMessage', text: '{"entities":[]}' }] };
  const client = {
    startThread: async () => ({ thread: { id: 'thread-1' } }),
    startTurn: async ({ outputSchema }) => {
      assert.deepEqual(Object.keys(outputSchema.properties), ['entities']);
      return { turn };
    },
    readThread: async () => ({ thread: { id: 'thread-1', turns: [turn] } }),
    subscribeNotifications: () => () => {}
  };
  const ports = createScreenplayCodexTurnPorts({
    withAppServerClient: operation => operation(client),
    readRuntimeConfig: async () => ({}),
    workingDirectory: process.cwd()
  });
  const identity = { episodeIndex: 30, category: 'people', sourceFingerprint: 'a'.repeat(64) };
  const result = await ports.runIdentityTurn({
    ...identity, episode: { text: '本集原文' }, prompt: '提取角色',
    outputSchema: episodeCandidateOutputSchema({ ...identity, version: 12 })
  });
  assert.deepEqual(result, { ...identity, entities: [] });
});
