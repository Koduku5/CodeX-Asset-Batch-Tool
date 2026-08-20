import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CodexRuntimeConfigAdapter,
  CodexRuntimeConfigAdapterError
} from '../src/ui/services/codex-runtime-config-adapter.mjs';

const config = Object.freeze({
  model: 'gpt-5.6-sol',
  reasoningEffort: 'high',
  analysisConcurrency: 4,
  modelLabel: 'gpt-5.6-sol',
  reasoningEffortLabel: 'high',
  source: 'software-settings'
});

test('Codex runtime config adapter reads and updates the task configuration endpoint', async () => {
  const requests = [];
  const adapter = new CodexRuntimeConfigAdapter({
    fetchImpl: async (url, init) => {
      requests.push([url, init]);
      return { ok: true, json: async () => ({ ok: true, data: config }) };
    }
  });

  assert.deepEqual(await adapter.get(), config);
  assert.deepEqual(await adapter.update({
    model: config.model,
    reasoningEffort: config.reasoningEffort,
    analysisConcurrency: config.analysisConcurrency
  }), config);
  assert.equal(requests[0][0], '/api/codex-agent/runtime-config');
  assert.equal(requests[0][1].method, 'GET');
  assert.equal(requests[1][1].method, 'PUT');
  assert.deepEqual(JSON.parse(requests[1][1].body), {
    model: config.model,
    reasoningEffort: config.reasoningEffort,
    analysisConcurrency: config.analysisConcurrency
  });
});

test('Codex runtime config adapter rejects invalid selections and malformed responses', async () => {
  const noFetch = new CodexRuntimeConfigAdapter({ fetchImpl: async () => { throw new Error('must not fetch'); } });
  await assert.rejects(
    () => noFetch.update({ model: '../unsafe', reasoningEffort: 'high', analysisConcurrency: 4 }),
    (error) => error instanceof CodexRuntimeConfigAdapterError
      && error.code === 'INVALID_CODEX_RUNTIME_CONFIG'
  );
  const malformed = new CodexRuntimeConfigAdapter({
    fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true, data: { model: 'gpt-5.6-sol' } }) })
  });
  await assert.rejects(
    () => malformed.get(),
    (error) => error instanceof CodexRuntimeConfigAdapterError && error.code === 'INVALID_RESPONSE'
  );
});
