import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import {
  GALLERY_IMAGE_NORMALIZER_TIMEOUT_MS,
  resolveTrustedPowerShellExecutable,
  runGalleryImageNormalizer
} from '../src/server/gallery-image-normalizer.mjs';

const runtime = async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-gallery-normalizer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'commands'), { recursive: true });
  await mkdir(join(root, 'pipeline'), { recursive: true });
  await writeFile(join(root, 'commands', 'python.ps1'), '# test\n');
  await writeFile(join(root, 'pipeline', 'normalize_reference_image.py'), '# test\n');
  return root;
};

const errorFor = (kind, _detail, cause) => Object.assign(new Error(kind, { cause }), { code: kind });

test('trusted PowerShell resolution ignores cwd and PATH and fails closed without a Windows root', async () => {
  assert.equal(GALLERY_IMAGE_NORMALIZER_TIMEOUT_MS, 60_000);
  const expected = win32.join('C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const executable = await resolveTrustedPowerShellExecutable({
    platform: 'win32',
    environment: { SystemRoot: 'C:\\Windows', PATH: 'C:\\attacker' },
    lstatImpl: async (path) => ({ isFile: () => path === expected, isSymbolicLink: () => false }),
    realpathImpl: async (path) => path
  });
  assert.equal(executable, expected);
  await assert.rejects(
    resolveTrustedPowerShellExecutable({ platform: 'win32', environment: {} }),
    /trusted Windows root is unavailable/u
  );
});

test('normalizer uses the trusted absolute executable and fixed runtime cwd', async (t) => {
  const scriptsRoot = await runtime(t);
  let invocation;
  const child = new EventEmitter();
  child.stderr = new PassThrough();
  const running = runGalleryImageNormalizer({
    source: 'source.png', destination: 'target.png', scriptsRoot, maxBytes: 20, maxPixels: 40,
    environment: { SystemRoot: 'C:\\Windows', PATH: 'C:\\project-root' },
    resolvePowerShellExecutable: async () => 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    spawnImpl: (executable, argumentsList, options) => {
      invocation = { executable, argumentsList, options };
      queueMicrotask(() => child.emit('close', 0));
      return child;
    },
    createError: errorFor
  });
  await running;
  assert.equal(invocation.executable, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.equal(invocation.options.cwd, scriptsRoot);
  assert.equal(invocation.options.shell, false);
  assert.deepEqual(invocation.argumentsList.slice(-4), ['source.png', 'target.png', '20', '40']);
});

test('hung normalizer is killed and only rejects after child exit', async (t) => {
  const scriptsRoot = await runtime(t);
  const child = new EventEmitter();
  child.stderr = new PassThrough();
  let killed = false;
  let closed = false;
  child.kill = (signal) => {
    assert.equal(signal, 'SIGKILL');
    killed = true;
    setTimeout(() => { closed = true; child.emit('close', null, 'SIGKILL'); }, 15);
    return true;
  };
  const running = runGalleryImageNormalizer({
    source: 'source.png', destination: 'target.png', scriptsRoot, maxBytes: 20, maxPixels: 40,
    resolvePowerShellExecutable: async () => 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    spawnImpl: () => child,
    timeoutMs: 5,
    terminationGraceMs: 100,
    createError: errorFor
  });
  await assert.rejects(running, (error) => error.code === 'timeout');
  assert.equal(killed, true);
  assert.equal(closed, true);
});
