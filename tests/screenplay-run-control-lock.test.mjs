import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createScreenplayRunControlLockExecutor
} from '../src/server/screenplay-pipeline/run-control-lock.mjs';

const deferred = () => {
  let resolve;
  const promise = new Promise((settle) => { resolve = settle; });
  return { promise, resolve };
};

test('local run-control waiters cannot starve the current owner release', async () => {
  const ownerEntered = deferred();
  const releaseEntered = deferred();
  const allowRelease = deferred();
  let lockHeld = false;
  let acquireCalls = 0;
  let releaseCalls = 0;
  const execute = createScreenplayRunControlLockExecutor({
    acquireLock: async () => {
      acquireCalls += 1;
      if (lockHeld) {
        const error = new Error('locked');
        error.code = 'PIPELINE_LOCKED';
        throw error;
      }
      lockHeld = true;
      return { token: `token-${acquireCalls}` };
    },
    releaseLock: async (_target, expected) => {
      releaseCalls += 1;
      assert.equal(expected.token, `token-${acquireCalls}`);
      releaseEntered.resolve();
      await allowRelease.promise;
      lockHeld = false;
    },
    waitForRetry: () => Promise.resolve(),
    maxAttempts: 3
  });

  const target = 'C:\\workspace\\project\\screenplay-run-control.json';
  const owner = execute(target, async () => {
    ownerEntered.resolve();
    return 'owner';
  });
  await ownerEntered.promise;
  await releaseEntered.promise;

  let waiterEntered = false;
  const waiter = execute(target, async () => {
    waiterEntered = true;
    return 'waiter';
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(acquireCalls, 1);
  assert.equal(releaseCalls, 1);
  assert.equal(waiterEntered, false);

  allowRelease.resolve();
  assert.deepEqual(await Promise.all([owner, waiter]), ['owner', 'waiter']);
  assert.equal(acquireCalls, 2);
  assert.equal(releaseCalls, 2);
});

test('run-control release preserves both the primary failure and cleanup failure', async () => {
  const primary = Object.assign(new Error('primary mutation failed'), {
    code: 'PRIMARY_MUTATION_FAILED'
  });
  const cleanup = new Error('lease release failed');
  const execute = createScreenplayRunControlLockExecutor({
    acquireLock: async () => ({ token: 'lease-token' }),
    releaseLock: async () => { throw cleanup; },
    waitForRetry: async () => {},
    maxAttempts: 1
  });

  await assert.rejects(
    execute('C:\\workspace\\project\\authority.lock', async () => { throw primary; }),
    (error) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.code, 'PRIMARY_MUTATION_FAILED');
      assert.equal(error.cause, primary);
      assert.deepEqual(error.errors, [primary, cleanup]);
      return true;
    }
  );
});

test('run-control still reports cleanup failure when the protected operation succeeds', async () => {
  const cleanup = new Error('lease release failed');
  const execute = createScreenplayRunControlLockExecutor({
    acquireLock: async () => ({ token: 'lease-token' }),
    releaseLock: async () => { throw cleanup; },
    waitForRetry: async () => {},
    maxAttempts: 1
  });

  await assert.rejects(
    execute('C:\\workspace\\project\\authority.lock', async () => 'committed'),
    (error) => error === cleanup
  );
});
