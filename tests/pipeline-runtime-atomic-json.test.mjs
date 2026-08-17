import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  syncDirectoryBestEffort,
  writeJsonAtomic,
} from '../engine/scripts/lib/pipeline-runtime/runtime-core.mjs';

const makeRoot = async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-runtime-atomic-json-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  return root;
};

test('atomic JSON replacement retries transient Windows sharing failures without a missing target', async (context) => {
  const root = await makeRoot(context);
  const target = path.join(root, 'state.json');
  const original = '{"state":"before"}\n';
  await writeFile(target, original, 'utf8');
  let attempts = 0;

  await writeJsonAtomic(target, { state: 'after' }, {
    delayImpl: async () => {},
    renameImpl: async (temporary, destination) => {
      attempts += 1;
      if (attempts <= 2) {
        assert.equal(await readFile(destination, 'utf8'), original);
        const error = new Error('injected sharing violation');
        error.code = 'EPERM';
        throw error;
      }
      await rename(temporary, destination);
    },
  });

  assert.equal(attempts, 3);
  assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), { state: 'after' });
  assert.deepEqual(await readdir(root), ['state.json']);
});

test('atomic JSON replacement does not retry a non-transient rename error', async (context) => {
  const root = await makeRoot(context);
  const target = path.join(root, 'state.json');
  let attempts = 0;

  await assert.rejects(
    writeJsonAtomic(target, { state: 'after' }, {
      delayImpl: async () => { throw new Error('delay must not run'); },
      renameImpl: async () => {
        attempts += 1;
        const error = new Error('injected invalid target');
        error.code = 'EINVAL';
        throw error;
      },
    }),
    (error) => error?.code === 'EINVAL',
  );

  assert.equal(attempts, 1);
  assert.deepEqual(await readdir(root), []);
});

test('directory durability never opens a Windows directory handle that can block child renames', async () => {
  let opened = false;
  const synced = await syncDirectoryBestEffort('unused', {
    platform: 'win32',
    openImpl: async () => {
      opened = true;
      throw new Error('Windows directory must not be opened');
    },
  });

  assert.equal(synced, false);
  assert.equal(opened, false);
});

test('directory durability syncs and closes a supported non-Windows directory handle', async () => {
  const events = [];
  const synced = await syncDirectoryBestEffort('directory', {
    platform: 'linux',
    openImpl: async (directory, mode) => ({
      sync: async () => events.push(['sync', directory, mode]),
      close: async () => events.push(['close', directory, mode]),
    }),
  });

  assert.equal(synced, true);
  assert.deepEqual(events, [
    ['sync', 'directory', 'r'],
    ['close', 'directory', 'r'],
  ]);
});
