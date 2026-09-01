import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { syncRegularFile } from '../engine/scripts/lib/exclusive-publication.mjs';
import { runWindowsNativeHandoff } from '../engine/scripts/lib/windows-native-handoff.mjs';

const createChild = () => {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  return child;
};

test('Windows native handoff waits for the acknowledged child to close its handles', async () => {
  const child = createChild();
  let settled = false;
  const handoff = runWindowsNativeHandoff({
    encodedCommand: 'ignored-by-test',
    env: {},
    expectsIdentity: true,
    spawnProcess: () => child
  }).then((result) => {
    settled = true;
    return result;
  });

  child.stdout.write('KA_IDENTITY|1|2|3|4|5|6\n');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);

  child.emit('close', 0);
  assert.deepEqual(await handoff, {
    exitCode: 0,
    identity: {
      dev: 1,
      devExact: '1',
      ino: 2,
      inoExact: '2',
      size: 3,
      sizeExact: '3',
      birthtimeMs: 4,
      ctimeMs: 5,
      mtimeMs: 6
    },
    stderr: ''
  });
});

test('Windows publication sync retries a transient sharing violation', async () => {
  const delays = [];
  let attempts = 0;
  let syncs = 0;
  let closes = 0;
  await syncRegularFile('result.png', {
    platform: 'win32',
    retryDelays: [15, 30],
    waitForRetry: async (delay) => { delays.push(delay); },
    openFile: async () => {
      attempts += 1;
      if (attempts === 1) throw Object.assign(new Error('sharing violation'), { code: 'EBUSY' });
      return {
        sync: async () => { syncs += 1; },
        close: async () => { closes += 1; }
      };
    }
  });

  assert.equal(attempts, 2);
  assert.equal(syncs, 1);
  assert.equal(closes, 1);
  assert.deepEqual(delays, [15]);
});

test('Windows publication sync keeps transient retries bounded and preserves the final error', async () => {
  const delays = [];
  let attempts = 0;
  const finalError = await syncRegularFile('result.png', {
    platform: 'win32',
    retryDelays: [1, 2],
    waitForRetry: async (delay) => { delays.push(delay); },
    openFile: async () => {
      attempts += 1;
      throw Object.assign(new Error(`sharing violation ${attempts}`), { code: 'EBUSY' });
    }
  }).then(() => null, (error) => error);

  assert.equal(attempts, 3);
  assert.equal(finalError?.code, 'EBUSY');
  assert.match(finalError?.message ?? '', /3/u);
  assert.deepEqual(delays, [1, 2]);
});

test('publication sync never retries a non-transient failure', async () => {
  let attempts = 0;
  await assert.rejects(syncRegularFile('result.png', {
    platform: 'win32',
    retryDelays: [1, 2],
    waitForRetry: async () => assert.fail('non-transient failure must not wait'),
    openFile: async () => {
      attempts += 1;
      throw Object.assign(new Error('invalid target'), { code: 'EINVAL' });
    }
  }), { code: 'EINVAL' });
  assert.equal(attempts, 1);
});
