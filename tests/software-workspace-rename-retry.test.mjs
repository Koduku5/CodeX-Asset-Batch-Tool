import assert from 'node:assert/strict';
import test from 'node:test';

import { renameWithRetry } from '../src/server/software-workspace/rename-retry.mjs';


test('workspace rename retries transient access failures with bounded exponential delays', async () => {
  let attempts = 0;
  const delays = [];
  await renameWithRetry('source', 'target', {
    renameImpl: async () => {
      attempts += 1;
      if (attempts <= 2) throw Object.assign(new Error('sharing violation'), { code: 'EPERM' });
    },
    delayImpl: async (milliseconds) => delays.push(milliseconds)
  });

  assert.equal(attempts, 3);
  assert.deepEqual(delays, [25, 50]);
});

test('workspace rename never retries a non-transient filesystem error', async () => {
  let attempts = 0;
  await assert.rejects(
    renameWithRetry('source', 'target', {
      renameImpl: async () => {
        attempts += 1;
        throw Object.assign(new Error('missing source'), { code: 'ENOENT' });
      },
      delayImpl: async () => { throw new Error('delay must not run'); }
    }),
    (error) => error?.code === 'ENOENT'
  );
  assert.equal(attempts, 1);
});
