import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readImageRevisionQueue } from '../engine/scripts/lib/image-revision/queue-store.mjs';
import { getImageRevisionPaths } from '../engine/scripts/lib/image-revision/paths.mjs';
import { assertSafeOutputPath } from '../engine/scripts/lib/pipeline_runtime.mjs';

test('revision queue remains readable when its temporary mutation lock is released during path validation', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'revision-lock-release-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const before = await readImageRevisionQueue(root);
  const paths = getImageRevisionPaths(root);
  await fs.writeFile(paths.queueMutationLockPath, 'temporary mutation lock');
  const realpath = fs.realpath;
  let released = false;
  t.mock.method(fs, 'realpath', async (target, ...args) => {
    if (path.resolve(String(target)) === paths.queueMutationLockPath && !released) {
      released = true;
      await fs.unlink(paths.queueMutationLockPath);
    }
    return realpath(target, ...args);
  });
  assert.deepEqual(await readImageRevisionQueue(root), before);
  assert.ok(released, 'the lock must disappear between metadata inspection and path resolution');
});

test('a required output that disappears during path validation is still rejected', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'required-output-release-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = path.join(root, 'required.png');
  await fs.writeFile(target, 'required output');
  const realpath = fs.realpath;
  t.mock.method(fs, 'realpath', async (candidate, ...args) => {
    if (path.resolve(String(candidate)) === target) await fs.unlink(target);
    return realpath(candidate, ...args);
  });
  await assert.rejects(assertSafeOutputPath(root, target, { targetMayBeMissing: false }), { code: 'ENOENT' });
});

test('optional output validation does not suppress path resolution permission errors', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'output-path-permission-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = path.join(root, 'output.png');
  await fs.writeFile(target, 'output');
  const realpath = fs.realpath;
  t.mock.method(fs, 'realpath', async (candidate, ...args) => {
    if (path.resolve(String(candidate)) === target) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return realpath(candidate, ...args);
  });
  await assert.rejects(assertSafeOutputPath(root, target), { code: 'EACCES' });
});

test('path validation rejects a parent replaced by an outside junction after metadata inspection', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'output-path-junction-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const safe = path.join(root, 'safe');
  const parent = path.join(safe, 'parent');
  const outside = path.join(root, 'outside');
  await fs.mkdir(parent, { recursive: true });
  await fs.mkdir(outside);
  const realpath = fs.realpath;
  t.mock.method(fs, 'realpath', async (candidate, ...args) => {
    if (path.resolve(String(candidate)) === parent) {
      await fs.rmdir(parent);
      await fs.symlink(outside, parent, process.platform === 'win32' ? 'junction' : 'dir');
    }
    return realpath(candidate, ...args);
  });
  await assert.rejects(assertSafeOutputPath(safe, path.join(parent, 'output.png')), /解析后越出/u);
});
