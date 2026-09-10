import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { withPipelineTransactionGuard } from '../engine/scripts/lib/pipeline-runtime/transaction-protocol/guard.mjs';

const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
const fixture = async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'ka-transaction-queue-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
};

test('concurrent local snapshot reads wait without consuming the external transaction deadline', async t => {
  const root = await fixture(t), entered = deferred(), release = deferred();
  const originalNow = Date.now;
  let busy = 0;
  const first = withPipelineTransactionGuard(root, async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  const next = withPipelineTransactionGuard(join(root, '.'), async () => 'current snapshot', {
    onBusy: () => { busy++; Date.now = () => originalNow() + 6000; },
  }).then(value => ({ value }), error => ({ error }));
  try {
    await new Promise(resolve => setTimeout(resolve, 400));
    release.resolve();
    await first;
    const result = await next;
    assert.equal(result.error, undefined, 'a local reader must not fail after waiting for a live local writer');
    assert.equal(result.value, 'current snapshot');
    assert.equal(busy, 1, 'local waiting retains one notification without repeated filesystem attempts');
  } finally {
    release.resolve();
    Date.now = originalNow;
    await Promise.allSettled([first, next]);
  }
});

test('a failed local transaction releases its queue and independent projects continue', async t => {
  const root = await fixture(t), other = await fixture(t), entered = deferred(), release = deferred();
  const failure = new Error('operation failed');
  const first = withPipelineTransactionGuard(root, async () => {
    entered.resolve(); await release.promise; throw failure;
  }).catch(error => error);
  await entered.promise;
  const next = withPipelineTransactionGuard(root, async () => 'next');
  try {
    assert.equal(await withPipelineTransactionGuard(other, async () => 'independent'), 'independent');
  } finally { release.resolve(); }
  assert.equal(await first, failure);
  assert.equal(await next, 'next');
});
