import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { writeJsonFileAtomic } from '../src/server/storage/atomic-json-file.mjs';

test('atomic JSON publication replaces an existing target without a missing-target window', async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-atomic-json-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const target = path.join(root, 'state.json');
  await writeFile(target, '{"version":"old"}\n', 'utf8');
  let observedOldTarget = false;

  await writeJsonFileAtomic(target, { version: 'new' }, {
    createToken: () => 'atomic-json-success-0001',
    renameImpl: async (temporary, destination) => {
      observedOldTarget = (await readFile(destination, 'utf8')).includes('old');
      const { rename } = await import('node:fs/promises');
      await rename(temporary, destination);
    },
  });

  assert.equal(observedOldTarget, true);
  assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), { version: 'new' });
});

test('failed atomic JSON publication preserves the old file and removes its temporary', async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-atomic-json-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const target = path.join(root, 'state.json');
  const temporary = `${target}.tmp-atomic-json-failure-0001`;
  await writeFile(target, '{"version":"old"}\n', 'utf8');

  await assert.rejects(
    writeJsonFileAtomic(target, { version: 'new' }, {
      createToken: () => 'atomic-json-failure-0001',
      renameImpl: async () => { throw new Error('injected install failure'); },
    }),
    /injected install failure/u,
  );
  assert.equal(await readFile(target, 'utf8'), '{"version":"old"}\n');
  await assert.rejects(access(temporary), { code: 'ENOENT' });
});

test('atomic JSON publication retries transient Windows sharing failures without exposing them to callers', async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-atomic-json-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const target = path.join(root, 'state.json');
  const original = '{"version":"old"}\n';
  await writeFile(target, original, 'utf8');
  const delays = [];
  let attempts = 0;

  await writeJsonFileAtomic(target, { version: 'new' }, {
    createToken: () => 'atomic-json-retry-0001',
    delayImpl: async (milliseconds) => delays.push(milliseconds),
    renameImpl: async (temporary, destination) => {
      attempts += 1;
      if (attempts <= 2) {
        assert.equal(await readFile(destination, 'utf8'), original);
        throw Object.assign(new Error('injected sharing violation'), { code: 'EPERM' });
      }
      await rename(temporary, destination);
    },
  });

  assert.equal(attempts, 3);
  assert.deepEqual(delays, [25, 50]);
  assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), { version: 'new' });
  assert.deepEqual(await readdir(root), ['state.json']);
});
