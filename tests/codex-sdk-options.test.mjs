import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createCodexSdkOptions } from '../src/server/codex-sdk-options.mjs';

test('every Codex SDK client explicitly follows the Windows system proxy', () => {
  const runtime = {
    platform: 'win32',
    version: '0.149.1',
    executablePath: 'C:\\bundle\\codex.exe',
    pathDirectories: ['C:\\bundle', 'C:\\bundle\\codex-path']
  };
  assert.deepEqual(createCodexSdkOptions({
    runtime,
    environment: { PATH: 'C:\\Windows' }
  }), {
    codexPathOverride: 'C:\\bundle\\codex.exe',
    env: { PATH: 'C:\\bundle;C:\\bundle\\codex-path;C:\\Windows' },
    config: {
      suppress_unstable_features_warning: true,
      features: {
        respect_system_proxy: true
      }
    }
  });
});

test('a models cache written by another Codex version is delegated to the bundled runtime', async (t) => {
  const fixture = await mkdtemp(join(tmpdir(), 'ka-codex-cache-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  await mkdir(fixture, { recursive: true });
  await writeFile(join(fixture, 'models_cache.json'), JSON.stringify({
    client_version: '0.150.0',
    models: []
  }), 'utf8');

  const options = createCodexSdkOptions({
    runtime: {
      platform: 'win32',
      version: '0.149.1',
      executablePath: 'C:\\bundle\\codex.exe',
      pathDirectories: ['C:\\bundle']
    },
    environment: {
      PATH: 'C:\\Windows',
      CODEX_HOME: fixture
    }
  });

  assert.equal(options.env.CODEX_HOME, fixture);
  assert.equal(options.codexPathOverride, 'C:\\bundle\\codex.exe');
});
