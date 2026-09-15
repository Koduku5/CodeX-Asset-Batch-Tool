import assert from 'node:assert/strict';
import test from 'node:test';

import { mergeAgentOutputSchema } from '../src/server/screenplay-pipeline/first-merge-contracts.mjs';
import { createScreenplayCodexTurnPorts } from '../src/server/screenplay-codex-turn-ports.mjs';

const mergeInvocation = Object.freeze({
  inputFingerprint: 'a'.repeat(64),
  rules: Object.freeze({ fingerprint: 'b'.repeat(64) })
});

const mergeCandidates = Object.freeze([
  Object.freeze({ candidates: Object.freeze([Object.freeze({ candidateId: 'CAND-EP0001-CHAR-0001' })]) })
]);

test('merge output contract uses the supported Structured Outputs array subset', () => {
  const operation = mergeAgentOutputSchema({
    invocation: mergeInvocation,
    episodeCandidateResults: mergeCandidates
  }).properties.operations.items;

  assert.deepEqual(operation.properties.type, { type: 'string', const: 'group' });
  assert.deepEqual(operation.properties.inputFingerprint, {
    type: 'string', const: mergeInvocation.inputFingerprint
  });
  assert.deepEqual(operation.properties.rulesFingerprint, {
    type: 'string', const: mergeInvocation.rules.fingerprint
  });
  assert.equal(Object.hasOwn(operation.properties.candidateIds, 'uniqueItems'), false);
  assert.equal(Object.hasOwn(operation.properties.reviewReasons, 'uniqueItems'), false);
});

test('invalid or unsupported output schema is rejected locally before an identity Agent turn starts', async () => {
  let startThreadCalls = 0;
  const ports = createScreenplayCodexTurnPorts({
    withAppServerClient: async operation => operation({
      startThread() {
        startThreadCalls += 1;
        throw new Error('App Server must not start an invalid structured turn');
      }
    }),
    readRuntimeConfig: async () => ({ model: null, reasoningEffort: null }),
    workingDirectory: process.cwd()
  });

  await assert.rejects(ports.runIdentityTurn({
    prompt: '归并输出合同预检',
    outputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['fixed'],
      properties: { fixed: { const: 'value' } }
    }
  }), (error) => error?.code === 'CODEX_OUTPUT_SCHEMA_INVALID'
    && error?.outcomeUnknown === false);
  await assert.rejects(ports.runIdentityTurn({
    prompt: '归并输出合同关键字预检',
    outputSchema: {
      type: 'array',
      uniqueItems: true,
      items: { type: 'string' }
    }
  }), (error) => error?.code === 'CODEX_OUTPUT_SCHEMA_INVALID'
    && error?.outcomeUnknown === false);
  assert.equal(startThreadCalls, 0);
});

test('a confirmed remote JSON-schema rejection retains its error code for the identity retry policy', async () => {
  const turn = { id: 'merge-schema-turn', status: 'failed', items: [], error: { message: JSON.stringify({
    error: { code: 'invalid_json_schema', message: "Invalid schema: 'uniqueItems' is not permitted" }, status: 400
  }) } };
  const ports = createScreenplayCodexTurnPorts({ workingDirectory: process.cwd(), withAppServerClient: op => op({
    startThread: async () => ({ thread: { id: 'merge-schema-thread' } }),
    startTurn: async () => ({ turn }), subscribeNotifications: () => () => {},
    readThread: async id => ({ thread: { id, turns: [turn] } })
  }) });
  await assert.rejects(ports.runIdentityTurn({ prompt: '身份分析远端 Schema 拒绝', outputSchema: { type: 'object' } }),
    e => e.code === 'invalid_json_schema' && e.outcomeUnknown === false && e.threadId === 'merge-schema-thread' && e.turnId === 'merge-schema-turn');
});
