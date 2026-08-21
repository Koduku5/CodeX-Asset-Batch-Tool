import assert from 'node:assert/strict';
import test from 'node:test';

import { createCodexSdkOptions } from '../src/server/codex-sdk-options.mjs';

test('every Codex SDK client explicitly follows the Windows system proxy', () => {
  const runtime = {
    platform: 'win32',
    version: '0.149.0',
    executablePath: 'C:\\bundle\\codex.exe',
    pathDirectories: ['C:\\bundle', 'C:\\bundle\\codex-path']
  };
  assert.deepEqual(createCodexSdkOptions({
    runtime,
    environment: { PATH: 'C:\\Windows' },
    assertCacheCompatible: () => {}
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
