import assert from 'node:assert/strict';
import { link, mkdtemp, mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';

import {
  syncGalleryDirectory,
  writeJsonAtomic,
  writeJsonImmutable
} from '../src/server/gallery/persistence.mjs';

const fixture = async (t, label) => {
  const root = await mkdtemp(join(tmpdir(), `ka-gallery-persistence-${label}-`));
  const directory = join(root, 'cache', '图库');
  await mkdir(directory, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, directory };
};

const tracedOperations = (events) => ({
  open: async (target, flags) => {
    events.push(`open:${basename(target)}`);
    const handle = await open(target, flags);
    return {
      writeFile: async (...args) => {
        events.push('write');
        return handle.writeFile(...args);
      },
      sync: async () => {
        events.push('file-sync');
        return handle.sync();
      },
      close: () => handle.close()
    };
  },
  rename: async (...args) => {
    events.push('rename');
    return rename(...args);
  },
  syncDirectory: async (directory) => {
    events.push(`directory-sync:${basename(directory)}`);
    return syncGalleryDirectory(directory);
  }
});

test('atomic JSON replacement syncs the temporary file before rename and parent directory after', async (t) => {
  const { root, directory } = await fixture(t, 'atomic');
  const target = join(directory, 'current.json');
  const events = [];
  await writeJsonAtomic(root, target, { version: 1 }, { operations: tracedOperations(events) });
  assert.ok(events.indexOf('file-sync') < events.indexOf('rename'));
  assert.ok(events.indexOf('rename') < events.indexOf('directory-sync:图库'));
  assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), { version: 1 });
});

test('immutable JSON publication syncs before link and reports directory sync failures', async (t) => {
  const { root, directory } = await fixture(t, 'immutable');
  const target = join(directory, 'receipt.json');
  const events = [];
  const linked = await writeJsonImmutable(root, target, { version: 1 }, {
    operations: {
      ...tracedOperations(events),
      link: async (source, destination) => {
        events.push('link');
        return link(source, destination);
      }
    }
  });
  assert.equal(linked, true);
  assert.ok(events.indexOf('file-sync') < events.indexOf('link'));
  assert.ok(events.indexOf('link') < events.indexOf('directory-sync:图库'));

  const retryTarget = join(directory, 'retry-receipt.json');
  const firstSyncFailure = Object.assign(new Error('first directory sync failed'), { code: 'EIO' });
  await assert.rejects(
    writeJsonImmutable(root, retryTarget, { version: 1 }, {
      operations: { syncDirectory: async () => { throw firstSyncFailure; } }
    }),
    firstSyncFailure
  );
  let retrySyncs = 0;
  assert.equal(await writeJsonImmutable(root, retryTarget, { version: 1 }, {
    operations: { syncDirectory: async () => { retrySyncs += 1; } }
  }), false);
  assert.equal(retrySyncs, 1);

  let racedSyncs = 0;
  assert.equal(await writeJsonImmutable(root, retryTarget, { version: 1 }, {
    operations: {
      lstat: async () => { throw Object.assign(new Error('raced'), { code: 'ENOENT' }); },
      syncDirectory: async () => { racedSyncs += 1; }
    }
  }), false);
  assert.equal(racedSyncs, 1);

  const failure = Object.assign(new Error('directory durability failed'), { code: 'EIO' });
  await assert.rejects(
    writeJsonAtomic(root, join(directory, 'index.json'), { version: 2 }, {
      operations: { syncDirectory: async () => { throw failure; } }
    }),
    failure
  );
});

test('temporary sync failure leaves the previous JSON untouched and removes the temp file', async (t) => {
  const { root, directory } = await fixture(t, 'failure');
  const target = join(directory, 'index.json');
  await writeFile(target, '{"version":1}\n', 'utf8');
  const failure = Object.assign(new Error('file sync failed'), { code: 'EIO' });
  await assert.rejects(
    writeJsonAtomic(root, target, { version: 2 }, {
      operations: {
        open: async (temporary, flags) => {
          const handle = await open(temporary, flags);
          return {
            writeFile: (...args) => handle.writeFile(...args),
            sync: async () => { throw failure; },
            close: () => handle.close()
          };
        }
      }
    }),
    failure
  );
  assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), { version: 1 });
  assert.deepEqual((await readdir(dirname(target))).filter((name) => name.endsWith('.tmp')), []);
});

test('directory fsync is best-effort only for known Windows limitations', async () => {
  const unsupported = Object.assign(new Error('unsupported'), { code: 'EPERM' });
  const openImpl = async () => { throw unsupported; };
  await syncGalleryDirectory('ignored', { openImpl, platform: 'win32' });
  await assert.rejects(
    syncGalleryDirectory('not-ignored', { openImpl, platform: 'linux' }),
    unsupported
  );
});
