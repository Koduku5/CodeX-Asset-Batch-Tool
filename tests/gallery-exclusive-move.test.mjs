import assert from 'node:assert/strict';
import { access, lstat, mkdtemp, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  moveFileNoReplace,
  unlinkFileExact
} from '../src/server/gallery/exclusive-move.mjs';
import {
  fileIdentity,
  sameFileAcrossPublicationRename
} from '../src/server/gallery/publication-identity.mjs';

test('Windows no-replace move retries bounded transient sharing failures', async () => {
  const delays = [];
  let attempts = 0;
  await moveFileNoReplace('source', 'target', {
    platform: 'win32',
    moveWindows: async () => {
      attempts += 1;
      if (attempts < 3) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    },
    waitForRetry: async (delay) => delays.push(delay),
    retryDelays: [5, 10, 20]
  });
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [5, 10]);
});

test('Windows no-replace move preserves the final transient code after retry exhaustion', async () => {
  let attempts = 0;
  await assert.rejects(moveFileNoReplace('source', 'target', {
    platform: 'win32',
    moveWindows: async () => {
      attempts += 1;
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    },
    waitForRetry: async () => {},
    retryDelays: [1, 2, 3]
  }), { code: 'EACCES' });
  assert.equal(attempts, 4);
});

test('Windows no-replace move never retries an occupied destination', async () => {
  let attempts = 0;
  await assert.rejects(moveFileNoReplace('source', 'target', {
    platform: 'win32',
    moveWindows: async () => {
      attempts += 1;
      throw Object.assign(new Error('occupied'), { code: 'EEXIST' });
    },
    waitForRetry: async () => assert.fail('destination conflicts are not transient'),
    retryDelays: [1, 2, 3]
  }), { code: 'EEXIST' });
  assert.equal(attempts, 1);
});

test('Windows exact unlink retries bounded transient sharing failures', async () => {
  const delays = [];
  let attempts = 0;
  await unlinkFileExact('source', {
    platform: 'win32',
    unlinkWindows: async () => {
      attempts += 1;
      if (attempts < 3) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    },
    waitForRetry: async (delay) => delays.push(delay),
    retryDelays: [5, 10, 20]
  });
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [5, 10]);
});

test('Windows exact namespace mutations preserve files while another writer handle is open', {
  skip: process.platform !== 'win32'
}, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'gallery-exclusive-held-writer-'));
  context.after(() => rm(directory, { recursive: true, force: true }));

  for (const action of ['move', 'unlink']) {
    await context.test(action, async () => {
      const source = join(directory, `${action}-source.png`);
      const target = join(directory, `${action}-target.png`);
      await writeFile(source, 'owned while writer is open');
      const expectedIdentity = fileIdentity(await lstat(source, { bigint: true }));
      const writer = await open(source, 'r+');
      try {
        const mutation = action === 'move'
          ? moveFileNoReplace(source, target, {
              expectedIdentity,
              retryDelays: [],
              waitForRetry: async () => assert.fail('retry is disabled for this probe')
            })
          : unlinkFileExact(source, {
              expectedIdentity,
              retryDelays: [],
              waitForRetry: async () => assert.fail('retry is disabled for this probe')
            });
        await assert.rejects(mutation, { code: 'EBUSY' });
        assert.equal(await readFile(source, 'utf8'), 'owned while writer is open');
        await assert.rejects(access(target), { code: 'ENOENT' });
      } finally {
        await writer.close();
      }

      if (action === 'move') {
        await moveFileNoReplace(source, target, { expectedIdentity });
        assert.equal(await readFile(target, 'utf8'), 'owned while writer is open');
      } else {
        await unlinkFileExact(source, { expectedIdentity });
        await assert.rejects(access(source), { code: 'ENOENT' });
      }
    });
  }
});

test('POSIX no-replace move delegates one atomic namespace transition', async () => {
  const calls = [];
  const expectedIdentity = Object.freeze({
    dev: 7,
    ino: 11,
    inoExact: '11',
    size: 17,
    birthtimeMs: 101,
    ctimeMs: 202,
    mtimeMs: 303
  });

  await moveFileNoReplace('/gallery/source.png', '/gallery/target.png', {
    platform: 'linux',
    expectedIdentity,
    movePosix: async (...argumentsList) => calls.push(argumentsList)
  });

  assert.deepEqual(calls, [[
    '/gallery/source.png',
    '/gallery/target.png',
    expectedIdentity,
    'linux'
  ]]);
});

test('unsupported namespace-move platforms fail closed before touching either path', async () => {
  let moveAttempts = 0;

  await assert.rejects(moveFileNoReplace('/gallery/source.png', '/gallery/target.png', {
    platform: 'freebsd',
    movePosix: async () => {
      moveAttempts += 1;
    }
  }), { code: 'ENOTSUP' });

  assert.equal(moveAttempts, 0);
});

test('POSIX exact unlink fails closed instead of checking then unlinking a path', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'gallery-exclusive-posix-unlink-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, 'source.png');
  await writeFile(source, 'external');

  await assert.rejects(unlinkFileExact(source, {
    platform: 'linux',
    expectedIdentity: fileIdentity(await lstat(source, { bigint: true }))
  }), { code: 'ENOTSUP' });

  assert.equal(await readFile(source, 'utf8'), 'external');
});

test('POSIX destination conflicts are returned without a fallback namespace mutation', async () => {
  let moveAttempts = 0;
  let waits = 0;

  await assert.rejects(moveFileNoReplace('/gallery/source.png', '/gallery/target.png', {
    platform: 'linux',
    movePosix: async () => {
      moveAttempts += 1;
      throw Object.assign(new Error('occupied'), { code: 'EEXIST' });
    },
    waitForRetry: async () => {
      waits += 1;
    }
  }), { code: 'EEXIST' });

  assert.equal(moveAttempts, 1);
  assert.equal(waits, 0);
});

test('native POSIX move installs once without replacing an occupied destination', {
  skip: !['linux', 'darwin'].includes(process.platform)
}, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'gallery-exclusive-posix-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, 'source.png');
  const target = join(directory, 'target.png');
  await writeFile(source, 'candidate');
  await moveFileNoReplace(source, target);
  assert.equal(await readFile(target, 'utf8'), 'candidate');
  await assert.rejects(access(source), { code: 'ENOENT' });

  const competingSource = join(directory, 'competing.png');
  await writeFile(competingSource, 'replacement');
  await assert.rejects(moveFileNoReplace(competingSource, target), { code: 'EEXIST' });
  assert.equal(await readFile(competingSource, 'utf8'), 'replacement');
  assert.equal(await readFile(target, 'utf8'), 'candidate');
});

test('publication rename identity requires the same volume file id and immutable bytes', () => {
  const prepared = { dev: 7, ino: 11, size: 67, birthtimeMs: 101, mtimeMs: 202 };
  assert.equal(sameFileAcrossPublicationRename(prepared, {
    ...prepared,
    birthtimeMs: 303
  }, 'win32'), true);
  assert.equal(sameFileAcrossPublicationRename(prepared, {
    ...prepared,
    birthtimeMs: 303
  }, 'linux'), false);
  assert.equal(sameFileAcrossPublicationRename(prepared, {
    ...prepared,
    ino: 12,
    birthtimeMs: 101
  }, 'win32'), false);
});

test('Windows name tunneling changes birthtime while preserving the moved file id', {
  skip: process.platform !== 'win32'
}, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'gallery-exclusive-move-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const target = join(directory, 'stable.png');
  const backup = join(directory, 'backup.png');
  const candidate = join(directory, 'candidate.png');
  await writeFile(target, 'previous');
  const previousIdentity = fileIdentity(await lstat(target, { bigint: true }));
  await moveFileNoReplace(target, backup, { expectedIdentity: previousIdentity });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await writeFile(candidate, 'candidate');
  const preparedInfo = await lstat(candidate);
  const prepared = fileIdentity(await lstat(candidate, { bigint: true }));
  await moveFileNoReplace(candidate, target, { expectedIdentity: prepared });
  const installedInfo = await lstat(target);
  const installed = fileIdentity(await lstat(target, { bigint: true }));

  assert.equal(preparedInfo.ino, installedInfo.ino);
  assert.notEqual(preparedInfo.birthtimeMs, installedInfo.birthtimeMs);
  assert.equal(sameFileAcrossPublicationRename(prepared, installed), true);
});

test('Windows exact move refuses a replacement at the source namespace', {
  skip: process.platform !== 'win32'
}, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'gallery-exclusive-source-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, 'source.png');
  const target = join(directory, 'target.png');
  const replacement = Buffer.from('same bytes, different writer');
  await writeFile(source, replacement);
  const expectedIdentity = fileIdentity(await lstat(source, { bigint: true }));
  await rm(source);
  await writeFile(source, replacement);

  await assert.rejects(
    moveFileNoReplace(source, target, { expectedIdentity }),
    { code: 'ESOURCECHANGED' }
  );
  assert.deepEqual(await readFile(source), replacement);
  await assert.rejects(access(target), { code: 'ENOENT' });
});

test('Windows exact unlink refuses a same-bytes replacement at the source namespace', {
  skip: process.platform !== 'win32'
}, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'gallery-exclusive-unlink-source-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, 'source.png');
  const replacement = Buffer.from('same bytes, different writer');
  await writeFile(source, replacement);
  const expectedIdentity = fileIdentity(await lstat(source, { bigint: true }));
  await rm(source);
  await writeFile(source, replacement);

  await assert.rejects(unlinkFileExact(source, { expectedIdentity }), {
    code: 'ESOURCECHANGED'
  });
  assert.deepEqual(await readFile(source), replacement);
});

test('Windows exact unlink refuses in-place content changed after identity capture', {
  skip: process.platform !== 'win32'
}, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'gallery-exclusive-unlink-content-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, 'source.png');
  await writeFile(source, 'owned-content');
  const expectedIdentity = fileIdentity(await lstat(source, { bigint: true }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  await writeFile(source, 'other-content');

  await assert.rejects(unlinkFileExact(source, { expectedIdentity }), {
    code: 'ESOURCECHANGED'
  });
  assert.equal(await readFile(source, 'utf8'), 'other-content');
});

test('Windows exact unlink removes the captured file object', {
  skip: process.platform !== 'win32'
}, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'gallery-exclusive-unlink-owned-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, 'source.png');
  await writeFile(source, 'owned');
  const captured = fileIdentity(await lstat(source, { bigint: true }));

  await unlinkFileExact(source, {
    expectedIdentity: Object.freeze({
      ...captured,
      ino: captured.ino + 1
    })
  });

  await assert.rejects(access(source), { code: 'ENOENT' });
});

test('Windows exact move consumes the lossless high file id', {
  skip: process.platform !== 'win32'
}, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'gallery-exclusive-high-id-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, 'source.png');
  const target = join(directory, 'target.png');
  await writeFile(source, 'candidate');
  const captured = fileIdentity(await lstat(source, { bigint: true }));
  if (BigInt(captured.inoExact) <= 0xffffffffn) {
    context.skip('the test filesystem did not allocate a high file id');
    return;
  }

  await moveFileNoReplace(source, target, {
    expectedIdentity: Object.freeze({
      ...captured,
      ino: captured.ino + 1
    })
  });

  assert.equal(await readFile(target, 'utf8'), 'candidate');
  await assert.rejects(access(source), { code: 'ENOENT' });
});

test('Windows exact move preserves the complete Unicode destination name', {
  skip: process.platform !== 'win32'
}, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'gallery-exclusive-unicode-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, '源-🧪.png');
  const targetName = '目标-🖼️-尾.png';
  const target = join(directory, targetName);
  await writeFile(source, 'candidate');
  const expectedIdentity = fileIdentity(await lstat(source, { bigint: true }));

  await moveFileNoReplace(source, target, { expectedIdentity });

  assert.deepEqual(await readdir(directory), [targetName]);
  assert.equal(await readFile(target, 'utf8'), 'candidate');
});

test('Windows exact move never replaces an occupied destination', {
  skip: process.platform !== 'win32'
}, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'gallery-exclusive-conflict-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, 'source.png');
  const target = join(directory, 'target.png');
  await writeFile(source, 'candidate');
  await writeFile(target, 'external');
  const expectedIdentity = fileIdentity(await lstat(source, { bigint: true }));

  await assert.rejects(moveFileNoReplace(source, target, { expectedIdentity }), { code: 'EEXIST' });

  assert.equal(await readFile(source, 'utf8'), 'candidate');
  assert.equal(await readFile(target, 'utf8'), 'external');
});
