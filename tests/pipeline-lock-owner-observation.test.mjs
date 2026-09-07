import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
const waitFor = (promise, signal) => new Promise((resolve, reject) => {
  const abort = () => reject(signal.reason);
  if (signal.aborted) return abort();
  signal.addEventListener('abort', abort, { once: true });
  promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
});
const freshLocks = () => import(new URL(
  `../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs?owner-test=${randomUUID()}`,
  import.meta.url
).href);
const fixture = async (context) => {
  const root = await fs.mkdtemp(join(tmpdir(), 'ka-lock-owner-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, lockPath: join(root, 'owner.lock'), guardPath: join(root, '.pipeline.mutation.lock') };
};

for (const change of ['release', 'new token', 'same token with new owner', 'unchanged stale owner']) {
  test(`slow Windows owner inspection permits release and fences ${change}`, {
    skip: process.platform !== 'win32', timeout: 10_000
  }, async (context) => {
    const { lockPath, guardPath } = await fixture(context);
    const child = childProcess.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore', windowsHide: true
    });
    await once(child, 'spawn');
    const exited = once(child, 'exit');
    const entered = deferred();
    const reply = deferred();
    const originalExecFile = childProcess.execFile;
    const mockExecFile = () => { throw new Error('unexpected callback execFile'); };
    mockExecFile[promisify.custom] = async (file, args) => {
      assert.equal(file, 'powershell.exe');
      assert.ok(args.join(' ').includes(`GetProcessById(${child.pid})`));
      entered.resolve();
      return reply.promise;
    };
    let contender;
    try {
      childProcess.execFile = mockExecFile;
      syncBuiltinESMExports();
      const locks = await freshLocks();
      const payload = { kind: 'project_execution', key: 'test-owner', leaseMode: 'transient' };
      const original = await locks.acquirePipelineLock(lockPath, payload);
      await fs.writeFile(lockPath, JSON.stringify({
        ...original, processId: child.pid, processStartTime: '2000-01-01T00:00:00.000Z'
      }));
      contender = locks.acquirePipelineLock(lockPath, payload)
        .then((lock) => ({ lock }), (error) => ({ error }));
      await waitFor(entered.promise, context.signal);
      assert.equal(await locks.readPipelineLock(guardPath), null,
        'owner inspection must not hold the guard needed by the owner to release');
      let replacement;
      if (change === 'release' || change === 'new token') {
        await locks.releasePipelineLock(lockPath, { token: original.token });
        if (change === 'new token') {
          replacement = await locks.acquirePipelineLock(lockPath, payload, { recoverStale: false });
          assert.notEqual(replacement.token, original.token);
        }
      } else if (change === 'same token with new owner') {
        replacement = await locks.rotatePipelineLock(lockPath, { token: original.token });
        assert.equal(replacement.token, original.token);
        assert.equal(replacement.processId, process.pid);
      }
      reply.resolve({ stdout: '2010-01-01T00:00:00.000Z', stderr: '' });
      const outcome = await waitFor(contender, context.signal);
      if (replacement) {
        assert.equal(outcome.error?.code, 'PIPELINE_LOCKED');
        assert.deepEqual(await locks.readPipelineLock(lockPath), replacement);
        await locks.releasePipelineLock(lockPath, { token: replacement.token });
      } else {
        assert.equal(outcome.error, undefined);
        assert.notEqual(outcome.lock.token, original.token);
        await locks.releasePipelineLock(lockPath, { token: outcome.lock.token });
      }
      assert.equal(await locks.readPipelineLock(guardPath), null);
    } finally {
      reply.resolve({ stdout: '', stderr: '' });
      childProcess.execFile = originalExecFile;
      syncBuiltinESMExports();
      child.kill();
      await exited;
      await contender;
    }
  });
}

test('an incomplete observation waits for guarded publication before validating the target', { timeout: 10_000 }, async (context) => {
  const { root, lockPath, guardPath } = await fixture(context);
  const locks = await freshLocks();
  const ownerPath = join(root, 'publisher.lock');
  const owner = await locks.acquirePipelineLock(ownerPath, { kind: 'test', key: 'publisher', leaseMode: 'transient' });
  await locks.releasePipelineLock(ownerPath, { token: owner.token });
  await fs.writeFile(guardPath, JSON.stringify({ ...owner, kind: 'lock_mutation' }));
  await fs.writeFile(lockPath, '{');
  const exhausted = deferred();
  const originalReadFile = fs.readFile;
  let targetReads = 0;
  context.mock.method(fs, 'readFile', async (path, ...args) => {
    const bytes = await originalReadFile(path, ...args);
    if (path === lockPath && ++targetReads === 3) exhausted.resolve();
    return bytes;
  });
  let settled = false;
  const contender = locks.acquirePipelineLock(lockPath, { kind: 'test', key: 'contender' })
    .then((lock) => ({ lock }), (error) => ({ error }))
    .finally(() => { settled = true; });
  try {
    await waitFor(exhausted.promise, context.signal);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false, 'an incomplete pre-read cannot bypass the publication guard');
    await fs.writeFile(lockPath, JSON.stringify(owner));
  } finally {
    await fs.unlink(guardPath);
  }
  const outcome = await contender;
  assert.equal(outcome.error?.code, 'PIPELINE_LOCKED');
  assert.deepEqual(await locks.readPipelineLock(lockPath), owner);
  await locks.releasePipelineLock(lockPath, { token: owner.token });
});

test('a permanently malformed target remains rejected and is never recovered from an unreadable observation', async (context) => {
  const { lockPath, guardPath } = await fixture(context);
  const locks = await freshLocks();
  await fs.writeFile(lockPath, '{');
  await assert.rejects(locks.acquirePipelineLock(lockPath, { kind: 'test', key: 'contender' }),
    /流水线锁不是有效 JSON/u);
  assert.equal(await fs.readFile(lockPath, 'utf8'), '{');
  assert.equal(await locks.readPipelineLock(guardPath), null);
});
