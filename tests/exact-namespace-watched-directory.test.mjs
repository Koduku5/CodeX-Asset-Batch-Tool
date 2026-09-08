import assert from 'node:assert/strict';
import { watch } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { captureFileIdentity, removeDirectoryExact } from '../engine/scripts/lib/exact-namespace.mjs';

test('exact directory retirement unlinks a watched candidate before the observer closes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ka-watched-retirement-'));
  const candidate = join(root, 'candidate');
  await mkdir(candidate);
  const observer = watch(candidate, () => {});
  // Windows may notify observers of deletion with an error event.
  observer.on('error', () => {});
  try {
    const identity = captureFileIdentity(await lstat(candidate, { bigint: true }));
    await removeDirectoryExact(candidate, { root, expectedIdentity: identity });
    await assert.rejects(lstat(candidate), { code: 'ENOENT' });
    assert.deepEqual(await readdir(root), []);
    await mkdir(candidate);
    await assert.rejects(removeDirectoryExact(candidate, { root, expectedIdentity: identity }), { code: 'ESOURCECHANGED' });
    assert.ok((await lstat(candidate)).isDirectory());
  } finally {
    observer.close();
    await rm(root, { recursive: true, force: true, maxRetries: 0 });
  }
});

test('a watched directory replacement is never removed using the original identity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ka-watched-replacement-'));
  const candidate = join(root, 'candidate');
  await mkdir(candidate);
  const observer = watch(candidate, () => {});
  observer.on('error', () => {});
  try {
    const identity = captureFileIdentity(await lstat(candidate, { bigint: true }));
    await rename(candidate, join(root, 'original'));
    await mkdir(candidate);
    await assert.rejects(removeDirectoryExact(candidate, { root, expectedIdentity: identity }), { code: 'ESOURCECHANGED' });
    assert.deepEqual((await readdir(root)).sort(), ['candidate', 'original']);
  } finally {
    observer.close();
    await rm(root, { recursive: true, force: true, maxRetries: 0 });
  }
});

test('exact directory retirement does not delete children or neighboring entries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ka-watched-nonempty-'));
  const candidate = join(root, 'candidate');
  await mkdir(candidate);
  await writeFile(join(candidate, 'retained.txt'), 'child');
  await writeFile(join(root, 'neighbor.txt'), 'neighbor');
  const observer = watch(candidate, () => {});
  observer.on('error', () => {});
  try {
    const identity = captureFileIdentity(await lstat(candidate, { bigint: true }));
    await assert.rejects(removeDirectoryExact(candidate, { root, expectedIdentity: identity }));
    assert.equal(await readFile(join(candidate, 'retained.txt'), 'utf8'), 'child');
    assert.equal(await readFile(join(root, 'neighbor.txt'), 'utf8'), 'neighbor');
  } finally {
    observer.close();
    await rm(root, { recursive: true, force: true, maxRetries: 0 });
  }
});

test('unsupported Windows directory disposition fails without retry or path-based fallback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ka-disposition-unsupported-'));
  const candidate = join(root, 'candidate');
  await mkdir(candidate);
  try {
    const identity = captureFileIdentity(await lstat(candidate, { bigint: true }));
    let nativeAttempts = 0;
    await assert.rejects(removeDirectoryExact(candidate, {
      root,
      expectedIdentity: identity,
      platform: 'win32',
      unlinkWindows: async (...args) => {
        nativeAttempts += 1;
        assert.deepEqual(args, [candidate, identity, root, true]);
        throw Object.assign(new Error('unsupported disposition'), { code: 'ENOTSUP' });
      },
      unlinkPosix: async () => assert.fail('unsupported deletion must not fall back'),
      waitForRetry: async () => assert.fail('unsupported deletion must not retry'),
    }), { code: 'ENOTSUP' });
    assert.equal(nativeAttempts, 1);
    assert.ok((await lstat(candidate)).isDirectory());
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 0 });
  }
});
