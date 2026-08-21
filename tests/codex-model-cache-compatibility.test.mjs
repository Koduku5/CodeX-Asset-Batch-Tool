import assert from 'node:assert/strict';
import test from 'node:test';

import { CodexLocalRuntimeError } from '../src/server/codex-local-runtime.mjs';
import { assertCodexModelsCacheCompatible } from '../src/server/codex-model-cache-compatibility.mjs';

test('models cache written by the same or an older Codex version is accepted', () => {
  assert.doesNotThrow(() => assertCodexModelsCacheCompatible({
    bundledVersion: '0.149.0',
    cacheVersion: '0.149.0'
  }));
  assert.doesNotThrow(() => assertCodexModelsCacheCompatible({
    bundledVersion: '0.149.0',
    cacheVersion: '0.148.0'
  }));
});

test('models cache written by a newer Codex version fails before task concurrency starts', () => {
  assert.throws(
    () => assertCodexModelsCacheCompatible({
      bundledVersion: '0.149.0',
      cacheVersion: '0.150.0'
    }),
    (error) => error instanceof CodexLocalRuntimeError
      && error.code === 'CODEX_MODELS_CACHE_INCOMPATIBLE'
      && /0\.150\.0.*0\.149\.0/u.test(error.message)
  );
});

test('missing or non-stable cache version is delegated to the CLI', () => {
  assert.doesNotThrow(() => assertCodexModelsCacheCompatible({
    bundledVersion: '0.149.0',
    cacheVersion: null
  }));
  assert.doesNotThrow(() => assertCodexModelsCacheCompatible({
    bundledVersion: '0.149.0',
    cacheVersion: '0.150.0-beta.1'
  }));
});
