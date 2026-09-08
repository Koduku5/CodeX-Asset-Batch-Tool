import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { writeJsonAtomic } from '../src/server/gallery/persistence.mjs';

const fixture = async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-atomic-rename-'));
  await mkdir(join(root, 'state'));
  const target = join(root, 'state', 'current.json');
  await writeFile(target, '{"version":1}\n');
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, target };
};

test('atomic JSON replacement retries a real Windows sharing violation after the reader closes', {
  skip: process.platform !== 'win32' ? 'requires Windows file sharing semantics' : false,
}, async (t) => {
  const { root, target } = await fixture(t);
  const script = '$stream = [IO.File]::Open($env:KA_SHARED_READ_TARGET, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read); try { [Console]::Out.WriteLine("ready"); [Console]::Out.Flush(); [Console]::ReadLine() | Out-Null } finally { $stream.Dispose() }';
  const reader = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    windowsHide: true,
    env: { ...process.env, KA_SHARED_READ_TARGET: target },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const closed = once(reader, 'close');
  reader.stdin.on('error', () => {});
  try {
    const [ready] = await once(reader.stdout, 'data');
    assert.match(ready.toString(), /ready/u);
    const attempts = [];
    let firstFailure;
    await writeJsonAtomic(root, target, { version: 2 }, {
      operations: {
        rename: async (source, destination) => {
          attempts.push(source);
          try { await rename(source, destination); }
          catch (error) {
            firstFailure ??= error;
            reader.stdin.end('\n');
            await closed;
            throw error;
          }
        },
      },
    });
    assert.ok(['EPERM', 'EACCES', 'EBUSY'].includes(firstFailure?.code));
    assert.equal(attempts.length, 2);
    assert.equal(new Set(attempts).size, 1);
    assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), { version: 2 });
    assert.deepEqual(await readdir(join(root, 'state')), ['current.json']);
  } finally {
    reader.stdin.end('\n');
    await closed;
  }
});

test('atomic rename permanent conflict exhausts bounded retries and preserves previous JSON', async (t) => {
  const { root, target } = await fixture(t);
  const error = Object.assign(new Error('sharing remains blocked'), { code: 'EPERM' });
  const waits = [];
  const attempts = [];
  await assert.rejects(writeJsonAtomic(root, target, { version: 2 }, {
    platform: 'win32',
    waitForRetry: async (delay) => waits.push(delay),
    operations: { rename: async (source) => { attempts.push(source); throw error; } },
  }), error);
  assert.deepEqual(waits, [15, 30, 60]);
  assert.equal(attempts.length, 4);
  assert.equal(new Set(attempts).size, 1);
  assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), { version: 1 });
  assert.deepEqual(await readdir(join(root, 'state')), ['current.json']);
});

test('atomic rename rechecks the admission guard before retry', async (t) => {
  const { root, target } = await fixture(t);
  let attempts = 0;
  const denied = new Error('workspace ownership changed');
  await assert.rejects(writeJsonAtomic(root, target, { version: 2 }, {
    platform: 'win32',
    waitForRetry: async () => {},
    beforeWrite: async () => { if (attempts > 0) throw denied; },
    operations: { rename: async () => { attempts += 1; throw Object.assign(new Error('sharing'), { code: 'EPERM' }); } },
  }), denied);
  assert.equal(attempts, 1);
  assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), { version: 1 });
});

test('atomic rename cannot replace a target directory introduced between attempts', async (t) => {
  const { root, target } = await fixture(t);
  let attempts = 0;
  await assert.rejects(writeJsonAtomic(root, target, { version: 2 }, {
    platform: 'win32',
    waitForRetry: async () => { await rename(target, join(root, 'previous.json')); await mkdir(target); },
    operations: { rename: async () => { attempts += 1; throw Object.assign(new Error('sharing'), { code: 'EPERM' }); } },
  }), { code: 'GALLERY_PATH_UNSAFE' });
  assert.equal(attempts, 1);
  assert.deepEqual(await readdir(target), []);
});

test('atomic rename preserves a different regular target introduced between attempts', async (t) => {
  const { root, target } = await fixture(t);
  let attempts = 0;
  await assert.rejects(writeJsonAtomic(root, target, { version: 2 }, {
    platform: 'win32',
    waitForRetry: async () => {
      await rename(target, join(root, 'previous.json'));
      await writeFile(target, '{"external":true}\n');
    },
    operations: { rename: async () => { attempts += 1; throw Object.assign(new Error('sharing'), { code: 'EPERM' }); } },
  }), { code: 'GALLERY_PATH_UNSAFE' });
  assert.equal(attempts, 1);
  assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), { external: true });
});

test('atomic rename never retries EIO or non-Windows permission failures', async (t) => {
  const { root, target } = await fixture(t);
  for (const [platform, code] of [['win32', 'EIO'], ['linux', 'EPERM']]) {
    let attempts = 0;
    const error = Object.assign(new Error('permanent filesystem failure'), { code });
    await assert.rejects(writeJsonAtomic(root, target, { version: 2 }, {
      platform,
      waitForRetry: async () => assert.fail('non-transient failure must not retry'),
      operations: { rename: async () => { attempts += 1; throw error; } },
    }), error);
    assert.equal(attempts, 1);
    assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), { version: 1 });
  }
});
