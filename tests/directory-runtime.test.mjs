import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { freezeDirectoryRuntime } from '../src/server/screenplay-pipeline/directory-runtime.mjs';

test('analysis freezes the business model and caps groups; changed source cannot reuse the run', async t => {
  const root = await mkdtemp(join(tmpdir(), 'directory-runtime-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const initial = await freezeDirectoryRuntime(root, 'source-a', async () => ({ model: 'business-model', reasoningEffort: 'low', analysisConcurrency: 10 }));
  assert.deepEqual(initial, { model: 'business-model', reasoningEffort: 'low', analysisConcurrency: 4 });
  assert.deepEqual(await freezeDirectoryRuntime(root, 'source-a', async () => { throw new Error('must use frozen settings'); }), initial);
  await assert.rejects(freezeDirectoryRuntime(root, 'source-b', async () => initial), { code: 'DIRECTORY_RUNTIME_INVALID' });
});
