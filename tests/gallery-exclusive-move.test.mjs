import assert from 'node:assert/strict';
import { lstat, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { moveFileNoReplace } from '../src/server/gallery/exclusive-move.mjs';
import { sameFileAcrossPublicationRename } from '../src/server/gallery/publication-identity.mjs';

test('Windows no-replace move retries bounded transient sharing failures', async () => {
  const delays = [];
  let attempts = 0;
  await moveFileNoReplace('source', 'target', {
    platform: 'win32',
    moveWindows: async () => {
      attempts += 1;
      if (attempts < 3) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    },
    waitForRetry: async (delay) => delays.push(delay),
    retryDelays: [5, 10, 20]
  });
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [5, 10]);
});

test('Windows no-replace move preserves the final transient code after retry exhaustion', async () => {
  let attempts = 0;
  await assert.rejects(moveFileNoReplace('source', 'target', {
    platform: 'win32',
    moveWindows: async () => {
      attempts += 1;
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    },
    waitForRetry: async () => {},
    retryDelays: [1, 2, 3]
  }), { code: 'EACCES' });
  assert.equal(attempts, 4);
});

test('Windows no-replace move never retries an occupied destination', async () => {
  let attempts = 0;
  await assert.rejects(moveFileNoReplace('source', 'target', {
    platform: 'win32',
    moveWindows: async () => {
      attempts += 1;
      throw Object.assign(new Error('occupied'), { code: 'EEXIST' });
    },
    waitForRetry: async () => assert.fail('destination conflicts are not transient'),
    retryDelays: [1, 2, 3]
  }), { code: 'EEXIST' });
  assert.equal(attempts, 1);
});

test('publication rename identity requires the same volume file id and immutable bytes', () => {
  const prepared = { dev: 7, ino: 11, size: 67, birthtimeMs: 101, mtimeMs: 202 };
  assert.equal(sameFileAcrossPublicationRename(prepared, {
    ...prepared,
    birthtimeMs: 303
  }), true);
  assert.equal(sameFileAcrossPublicationRename(prepared, {
    ...prepared,
    ino: 12,
    birthtimeMs: 101
  }), false);
});

test('Windows name tunneling changes birthtime while preserving the moved file id', {
  skip: process.platform !== 'win32'
}, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'gallery-exclusive-move-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const target = join(directory, 'stable.png');
  const backup = join(directory, 'backup.png');
  const candidate = join(directory, 'candidate.png');
  await writeFile(target, 'previous');
  await moveFileNoReplace(target, backup);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await writeFile(candidate, 'candidate');
  const prepared = await lstat(candidate);
  await moveFileNoReplace(candidate, target);
  const installed = await lstat(target);

  assert.equal(prepared.ino, installed.ino);
  assert.notEqual(prepared.birthtimeMs, installed.birthtimeMs);
  assert.equal(sameFileAcrossPublicationRename({
    dev: prepared.dev,
    ino: prepared.ino,
    size: prepared.size,
    mtimeMs: prepared.mtimeMs
  }, {
    dev: installed.dev,
    ino: installed.ino,
    size: installed.size,
    mtimeMs: installed.mtimeMs
  }), true);
});
