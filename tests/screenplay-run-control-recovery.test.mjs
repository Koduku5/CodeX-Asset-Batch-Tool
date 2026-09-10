import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createScreenplayRunControlLockExecutor, runWithCleanupEvidence } from '../src/server/screenplay-pipeline/run-control-lock.mjs';
import { acquirePipelineLock, readPipelineLock, releasePipelineLockIfPresent } from '../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';

const fixture = async (context) => {
  const root = await fs.mkdtemp(join(tmpdir(), 'run-control-recovery-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  return join(root, 'screenplay-run-control.json');
};
const busy = () => Object.assign(new Error('mutation guard temporarily busy'), { code: 'PIPELINE_LOCKED' });

test('a transient release failure cannot block completed work from settling', { timeout: 3000 }, async (context) => {
  const target = await fixture(context);
  let releaseCalls = 0;
  const execute = createScreenplayRunControlLockExecutor({
    maxAttempts: 2, waitForRetry: async () => {},
    releaseLock: async (...args) => {
      if (++releaseCalls === 1) throw busy();
      return releasePipelineLockIfPresent(...args);
    }
  });
  const steps = [];
  await runWithCleanupEvidence(
    () => execute(target, async () => { steps.push('checkpoint'); }),
    () => execute(target, async () => { steps.push('settled'); })
  );
  assert.deepEqual(steps, ['checkpoint', 'settled']);
  assert.equal(await readPipelineLock(target), null);
});

test('persistent release failure blocks fresh acquisition promptly and retries exact release later', { timeout: 3000 }, async (context) => {
  const target = await fixture(context);
  let failRelease = true;
  let acquireCalls = 0;
  const execute = createScreenplayRunControlLockExecutor({
    acquireLock: async (...args) => { acquireCalls++; return acquirePipelineLock(...args); },
    releaseLock: async (...args) => { if (failRelease) throw busy(); return releasePipelineLockIfPresent(...args); },
    maxAttempts: 2, waitForRetry: async () => {}
  });
  await assert.rejects(execute(target, async () => {}), { code: 'PIPELINE_LOCKED' });
  const original = await readPipelineLock(target);
  await assert.rejects(execute(target, async () => assert.fail('must not enter')), {
    code: 'SCREENPLAY_RUN_CONTROL_RELEASE_PENDING'
  });
  assert.equal(acquireCalls, 1, 'retry release before acquiring the unreleased lock');
  assert.equal((await readPipelineLock(target)).token, original.token);
  failRelease = false;
  assert.equal(await execute(target, async () => 'recovered'), 'recovered');
  assert.equal(await readPipelineLock(target), null);
});

test('pending cleanup never deletes a replacement owner token', { timeout: 3000 }, async (context) => {
  const target = await fixture(context);
  let failRelease = true;
  const execute = createScreenplayRunControlLockExecutor({
    releaseLock: async (...args) => { if (failRelease) throw busy(); return releasePipelineLockIfPresent(...args); },
    maxAttempts: 2, waitForRetry: async () => {}
  });
  await assert.rejects(execute(target, async () => {}));
  const replacement = { ...await readPipelineLock(target), token: 'replacement-token' };
  await fs.writeFile(target, JSON.stringify(replacement));
  failRelease = false;
  await assert.rejects(execute(target, async () => assert.fail('must not enter')), {
    code: 'SCREENPLAY_RUN_CONTROL_RELEASE_PENDING'
  });
  assert.deepEqual(await readPipelineLock(target), replacement);
});
