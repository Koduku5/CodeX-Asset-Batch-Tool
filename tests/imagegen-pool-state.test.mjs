import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  imagegenPoolAdmission,
  imagegenPoolStatePath,
  readImagegenPoolState,
  reconcileImagegenPoolState,
  recordImagegenPoolFailure,
  recordImagegenPoolSuccess
} from '../engine/scripts/lib/imagegen-pool-state.mjs';

test('pool throttling preserves configured maximum and recovers one slot after stable successes', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-imagegen-pool-state-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(root, { recursive: true });
  const statePath = imagegenPoolStatePath(root);

  assert.equal((await reconcileImagegenPoolState(statePath, 4)).effectiveConcurrency, 4);
  assert.equal((await recordImagegenPoolFailure(statePath, 4, 'SERVICE_BUSY')).effectiveConcurrency, 3);
  assert.equal((await recordImagegenPoolFailure(statePath, 4, 'INVALID_IMAGE')).effectiveConcurrency, 3);
  assert.equal((await recordImagegenPoolFailure(statePath, 4, 'RATE_LIMIT')).effectiveConcurrency, 2);
  assert.equal((await recordImagegenPoolFailure(statePath, 4, 'TOO_MANY_REQUESTS')).effectiveConcurrency, 1);

  const blocked = imagegenPoolAdmission({
    state: await readImagegenPoolState(statePath, 4),
    slot: 2,
    activeCount: 0
  });
  assert.deepEqual(blocked, {
    done: true,
    busy: true,
    throttled: true,
    effectiveConcurrency: 1,
    configuredConcurrency: 4
  });

  await recordImagegenPoolSuccess(statePath, 4);
  await recordImagegenPoolSuccess(statePath, 4);
  assert.equal((await recordImagegenPoolSuccess(statePath, 4)).effectiveConcurrency, 2);
  await recordImagegenPoolSuccess(statePath, 4);
  await recordImagegenPoolSuccess(statePath, 4);
  assert.equal((await recordImagegenPoolSuccess(statePath, 4)).effectiveConcurrency, 3);
  await recordImagegenPoolSuccess(statePath, 4);
  await recordImagegenPoolSuccess(statePath, 4);
  const recovered = await recordImagegenPoolSuccess(statePath, 4);
  assert.equal(recovered.effectiveConcurrency, 4);
  assert.equal(recovered.configuredConcurrency, 4);
});

test('pool configuration changes do not erase an active throttle reduction', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-imagegen-pool-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const statePath = imagegenPoolStatePath(root);

  await reconcileImagegenPoolState(statePath, 4);
  await recordImagegenPoolFailure(statePath, 4, 'TOO_MANY_REQUESTS');
  assert.equal((await reconcileImagegenPoolState(statePath, 3)).effectiveConcurrency, 3);
  assert.equal((await reconcileImagegenPoolState(statePath, 4)).effectiveConcurrency, 4);

  const independentPath = imagegenPoolStatePath(path.join(root, 'other-pool'));
  await mkdir(path.dirname(independentPath), { recursive: true });
  const independent = await reconcileImagegenPoolState(independentPath, 3);
  assert.equal(independent.effectiveConcurrency, 3);
});

test('a fixed derivation pool keeps its old two-slot throttle when upgraded to four', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ka-imagegen-derivation-upgrade-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const statePath = imagegenPoolStatePath(root);
  await reconcileImagegenPoolState(statePath, 2);
  const upgraded = await reconcileImagegenPoolState(statePath, 4, {
    preserveEffectiveOnIncrease: true
  });
  assert.equal(upgraded.configuredConcurrency, 4);
  assert.equal(upgraded.effectiveConcurrency, 2);
});
