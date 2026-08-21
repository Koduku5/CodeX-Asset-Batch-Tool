import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import {
  CodexLocalRuntimeError,
  environmentWithBundledCodex,
  resolveBundledCodexRuntime,
  resolveCodexTarget
} from '../src/server/codex-local-runtime.mjs';
import { createCodexSdkOptions } from '../src/server/codex-sdk-options.mjs';

test('bundled Codex resolution is platform-specific and never consults PATH', () => {
  const checked = [];
  const runtime = resolveBundledCodexRuntime({
    platform: 'win32',
    arch: 'x64',
    resolveCodexPackageJson: () => 'C:\\sidecar\\node_modules\\@openai\\codex\\package.json',
    readCodexPackage: () => ({ version: '0.149.0' }),
    resolvePlatformPackageJson: (packageName) => {
      assert.equal(packageName, '@openai/codex-win32-x64');
      return 'C:\\sidecar\\node_modules\\@openai\\codex-win32-x64\\package.json';
    },
    isFile: (candidate) => {
      checked.push(candidate);
      return candidate.endsWith(path.join('bin', 'codex.js'))
        || candidate.endsWith(path.join('bin', 'codex.exe'))
        || candidate.endsWith('codex-package.json');
    },
    isDirectory: (candidate) => candidate.endsWith('codex-path')
  });

  assert.equal(runtime.source, 'bundled-npm');
  assert.equal(runtime.version, '0.149.0');
  assert.equal(runtime.targetTriple, 'x86_64-pc-windows-msvc');
  assert.match(runtime.cliEntry, /node_modules[\\/]@openai[\\/]codex[\\/]bin[\\/]codex\.js$/u);
  assert.match(runtime.executablePath, /codex-win32-x64[\\/]vendor[\\/]x86_64-pc-windows-msvc[\\/]bin[\\/]codex\.exe$/u);
  assert.equal(checked.some((candidate) => /WindowsApps/iu.test(candidate)), false);
});

test('bundled Codex tools take precedence over an inaccessible WindowsApps PATH entry', () => {
  const runtime = {
    platform: 'win32',
    version: '0.149.0',
    executablePath: 'C:\\sidecar\\vendor\\bin\\codex.exe',
    pathDirectories: ['C:\\sidecar\\vendor\\bin', 'C:\\sidecar\\vendor\\codex-path']
  };
  const environment = environmentWithBundledCodex({
    PATH: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_private\\app\\resources;C:\\Windows\\System32',
    Path: 'C:\\duplicate-must-be-removed',
    CODEX_HOME: 'C:\\Users\\tester\\.codex',
    INVALID: undefined
  }, runtime);

  assert.equal(Object.hasOwn(environment, 'PATH'), false);
  assert.deepEqual(environment.Path.split(';').slice(0, 2), runtime.pathDirectories);
  assert.match(environment.Path, /duplicate-must-be-removed/iu);
  assert.doesNotMatch(environment.Path, /OpenAI\.Codex_private/iu);
  assert.equal(environment.CODEX_HOME, 'C:\\Users\\tester\\.codex');
  assert.equal(Object.hasOwn(environment, 'INVALID'), false);
});

test('every SDK client is pinned to the bundled executable and bundled tool PATH', () => {
  const runtime = {
    platform: 'win32',
    executablePath: 'C:\\sidecar\\vendor\\bin\\codex.exe',
    pathDirectories: ['C:\\sidecar\\vendor\\bin', 'C:\\sidecar\\vendor\\codex-path']
  };
  const options = createCodexSdkOptions({
    runtime,
    environment: { PATH: 'C:\\Program Files\\WindowsApps\\private' },
    assertCacheCompatible: () => {}
  });

  assert.equal(options.codexPathOverride, runtime.executablePath);
  assert.deepEqual(options.env.PATH.split(';').slice(0, 2), runtime.pathDirectories);
  assert.deepEqual(options.config, {
    suppress_unstable_features_warning: true,
    features: { respect_system_proxy: true }
  });
});

test('unsupported platforms fail before any ambient executable lookup', () => {
  assert.throws(
    () => resolveCodexTarget('win32', 'ia32'),
    (error) => error instanceof CodexLocalRuntimeError && error.code === 'CODEX_PLATFORM_UNSUPPORTED'
  );
});
