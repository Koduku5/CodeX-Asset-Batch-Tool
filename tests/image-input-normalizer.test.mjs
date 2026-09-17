import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import test from 'node:test';

import {
  createImageInputNormalizer,
  IMAGE_INPUT_NORMALIZER_TIMEOUT_MS,
  resolveTrustedPowerShellExecutable,
  runImageInputTool
} from '../src/server/image-input-normalizer.mjs';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

const runtime = async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-gallery-normalizer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'commands'), { recursive: true });
  await mkdir(join(root, 'pipeline'), { recursive: true });
  await writeFile(join(root, 'commands', 'python.ps1'), '# test\n');
  await writeFile(join(root, 'pipeline', 'normalize_reference_image.py'), '# test\n');
  return root;
};

test('trusted PowerShell resolution ignores cwd and PATH and fails closed without a Windows root', async () => {
  assert.equal(IMAGE_INPUT_NORMALIZER_TIMEOUT_MS, 60_000);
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

test('image input tool uses the trusted absolute executable and fixed runtime cwd', async (t) => {
  const scriptsRoot = await runtime(t);
  let invocation;
  const child = new EventEmitter();
  child.stderr = new PassThrough();
  const running = runImageInputTool({
    source: 'source.png', destination: 'target.png', scriptsRoot, maxBytes: 20, maxPixels: 40,
    environment: { SystemRoot: 'C:\\Windows', PATH: 'C:\\project-root' },
    resolvePowerShellExecutable: async () => 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    spawnImpl: (executable, argumentsList, options) => {
      invocation = { executable, argumentsList, options };
      queueMicrotask(() => child.emit('close', 0));
      return child;
    }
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
  const running = runImageInputTool({
    source: 'source.png', destination: 'target.png', scriptsRoot, maxBytes: 20, maxPixels: 40,
    resolvePowerShellExecutable: async () => 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    spawnImpl: () => child,
    timeoutMs: 5,
    terminationGraceMs: 100
  });
  await assert.rejects(running, (error) => error.reason === 'timeout');
  assert.equal(killed, true);
  assert.equal(closed, true);
});

test('one normalization transaction owns upload, validation, snapshot and cleanup', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-image-input-project-'));
  const runtimeRoot = await mkdtemp(join(tmpdir(), 'ka-image-input-runtime-'));
  const temporaryRoot = await mkdtemp(join(tmpdir(), 'ka-image-input-workspaces-'));
  const scriptsRoot = join(runtimeRoot, 'scripts');
  t.after(() => Promise.all([
    rm(root, { recursive: true, force: true }),
    rm(runtimeRoot, { recursive: true, force: true }),
    rm(temporaryRoot, { recursive: true, force: true })
  ]));
  await mkdir(scriptsRoot, { recursive: true });
  const normalizer = createImageInputNormalizer({
    materializeProjectRuntime: async () => ({ scriptsRoot }),
    temporaryRoot,
    runTool: async ({ source, destination }) => copyFile(source, destination)
  });

  const normalized = await normalizer.normalize({
    projectId: 'project-a',
    projectRoot: root,
    sourceName: 'input.webp',
    stream: Readable.from([PNG])
  });

  assert.deepEqual(normalized.bytes, PNG);
  assert.equal(normalized.size, PNG.length);
  assert.equal(normalized.width, 1);
  assert.equal(normalized.height, 1);
  assert.deepEqual(await readdir(temporaryRoot), []);
});
