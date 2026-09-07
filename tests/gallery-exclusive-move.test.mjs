import assert from 'node:assert/strict';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import {
  access,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setWindowsCreationTime } from './support/windows-creation-time.mjs';

import {
  createOwnedPublicationCandidate,
  discoverOwnedPublicationCandidates,
  installExclusivePublication
} from '../engine/scripts/lib/exclusive-publication.mjs';
import { assertSafeOutputPath } from '../engine/scripts/lib/pipeline_runtime.mjs';
import {
  captureFileIdentity,
  createPrivateDirectoryNoReplace,
  moveDirectoryNoReplace,
  replacePrivateFileContentsExact,
  removeDirectoryExact,
  reservePrivateFileNoReplace,
} from '../engine/scripts/lib/exact-namespace.mjs';
import {
  moveFileNoReplace,
  unlinkFileExact
} from '../src/server/gallery/exclusive-move.mjs';
import {
  fileIdentity,
  preparedIdentitySurvivesHardLink,
  sameFileIdentity,
  sameFileAcrossPublicationRename
} from '../src/server/gallery/publication-identity.mjs';

test('Windows copy publication performs an exclusive copy instead of an implicit move',
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'gallery-exclusive-copy-contract-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const sourcePath = join(root, 'candidate.png');
    const targetPath = join(root, 'published.png');
    await writeFile(sourcePath, 'copy contract');
    const preparedIdentity = fileIdentity(await lstat(sourcePath, { bigint: true }));
    let copyAttempts = 0;
    let moveAttempts = 0;

    await installExclusivePublication({
      root,
      sourcePath,
      targetPath,
      preparedIdentity,
      expected: { content: 'copy contract' },
      assertSafePath: assertSafeOutputPath,
      readSnapshot: async (target) => ({ content: await readFile(target, 'utf8') }),
      snapshotsMatch: (left, right) => left?.content === right?.content,
      fileIdentity,
      sameFileIdentity,
      sameFileAcrossPublicationRename,
      preparedIdentitySurvivesHardLink,
      unlinkSourceAnchored: async ({ sourcePath: owned }) => rm(owned),
      syncDirectory: async () => {},
      conflict: (message) => Object.assign(new Error(message), { code: 'EPUBLISH' }),
      retractPublishedTarget: async ({ targetPath: owned }) => rm(owned, { force: true }),
      platform: 'win32',
      publicationMode: 'copy',
      copyFile: async (source, target, mode) => {
        copyAttempts += 1;
        await copyFile(source, target, mode);
      },
      moveFileNoReplace: async () => {
        moveAttempts += 1;
        throw new Error('copy mode must not move');
      },
      lstat: (target) => lstat(target, { bigint: true }),
      syncPublishedFile: async () => {}
    });

    assert.equal(copyAttempts, 1);
    assert.equal(moveAttempts, 0);
    assert.equal(await readFile(targetPath, 'utf8'), 'copy contract');
    await assert.rejects(access(sourcePath), { code: 'ENOENT' });
  });

test('owned candidate creation never binds a same-bytes replacement between copy and identity read', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gallery-owned-candidate-bind-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourcePath = join(root, 'source.png');
  const bytes = Buffer.from('creator-bound candidate bytes');
  await writeFile(sourcePath, bytes);
  let replacedPath = null;
  let replacementIdentity = null;
  let replacementReached = false;
  const conflict = (message) => Object.assign(new Error(message), {
    code: 'OWNED_CANDIDATE_CONFLICT'
  });
  const readCandidate = async (target) => ({
    identity: fileIdentity(await lstat(target, { bigint: true })),
    snapshot: await readFile(target)
  });
  const snapshotsMatch = (actual, expected) => Buffer.compare(actual, expected) === 0;

  await assert.rejects(createOwnedPublicationCandidate({
    root,
    parentPath: root,
    containerPrefix: '.candidate-bind-',
    sourcePath,
    expected: bytes,
    assertSafePath: assertSafeOutputPath,
    fileIdentity,
    readCandidate,
    snapshotsMatch,
    syncDirectory: async () => {},
    conflict,
    maybeFault: async (stage, payload) => {
      if (stage !== 'after_owned_candidate_copy_before_path_identity') return;
      replacementReached = true;
      replacedPath = payload.temporaryPath;
      const replacement = `${replacedPath}.external`;
      await writeFile(replacement, bytes);
      replacementIdentity = fileIdentity(await lstat(replacement, { bigint: true }));
      await rm(replacedPath);
      await rename(replacement, replacedPath);
    }
  }), { code: 'OWNED_CANDIDATE_CONFLICT' });

  assert.equal(replacementReached, true);
  const retainedIdentity = fileIdentity(await lstat(replacedPath, { bigint: true }));
  assert.equal(retainedIdentity.inoExact, replacementIdentity.inoExact);
  assert.deepEqual(await readFile(replacedPath), bytes);

  const recovered = await createOwnedPublicationCandidate({
    root,
    parentPath: root,
    containerPrefix: '.candidate-bind-',
    sourcePath,
    expected: bytes,
    assertSafePath: assertSafeOutputPath,
    fileIdentity,
    readCandidate,
    snapshotsMatch,
    syncDirectory: async () => {},
    conflict
  });
  assert.notEqual(recovered.temporaryPath, replacedPath);
  const replayed = await discoverOwnedPublicationCandidates({
    root,
    parentPath: root,
    containerPrefix: '.candidate-bind-',
    assertSafePath: assertSafeOutputPath,
    fileIdentity,
    readCandidate,
    snapshotsMatch,
    expected: bytes
  });
  assert.equal(replayed.candidates.length, 1);
  assert.equal(replayed.candidates[0].temporaryPath, recovered.temporaryPath);
  assert.deepEqual(await readFile(replacedPath), bytes);
});

test('owned candidate creation preserves a container replaced after exclusive create', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gallery-owned-container-bind-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourcePath = join(root, 'source.png');
  const bytes = Buffer.from('container creator identity');
  await writeFile(sourcePath, bytes);
  let externalContainer = null;
  let externalIdentity = null;
  const guardedSafePath = async (safeRoot, target, options) => {
    await assertSafeOutputPath(safeRoot, target, options);
    if (externalContainer !== null || options.targetMayBeMissing
      || !target.includes('.container-bind-')) return;
    externalContainer = target;
    await rename(target, `${target}.creator`);
    await mkdir(target);
    externalIdentity = fileIdentity(await lstat(target, { bigint: true }));
  };

  await assert.rejects(createOwnedPublicationCandidate({
    root,
    parentPath: root,
    containerPrefix: '.container-bind-',
    sourcePath,
    expected: bytes,
    assertSafePath: guardedSafePath,
    fileIdentity,
    readCandidate: async (target) => ({
      identity: fileIdentity(await lstat(target, { bigint: true })),
      snapshot: await readFile(target)
    }),
    snapshotsMatch: (actual, expected) => Buffer.compare(actual, expected) === 0,
    syncDirectory: async () => {},
    conflict: (message) => Object.assign(new Error(message), {
      code: 'OWNED_CANDIDATE_CONFLICT'
    })
  }), { code: 'OWNED_CANDIDATE_CONFLICT' });

  const retained = fileIdentity(await lstat(externalContainer, { bigint: true }));
  assert.equal(retained.inoExact, externalIdentity.inoExact);
  assert.deepEqual(await readdir(externalContainer), []);
});

test('owned candidate creation never follows a container junction swapped before candidate bind', {
  skip: process.platform !== 'win32'
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gallery-owned-candidate-parent-bind-'));
  const outside = await mkdtemp(join(tmpdir(), 'gallery-owned-candidate-outside-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const probe = join(root, 'junction-probe');
  try {
    await symlink(outside, probe, 'junction');
    await rm(probe);
  } catch (error) {
    if (['EACCES', 'EPERM', 'UNKNOWN'].includes(error?.code)) {
      t.skip('Windows policy does not permit creating a directory junction');
      return;
    }
    throw error;
  }
  const sourcePath = join(root, 'source.png');
  const bytes = Buffer.from('candidate parent-bound bytes');
  await writeFile(sourcePath, bytes);
  const escapedCandidate = join(outside, 'candidate.png');
  let swapped = false;
  const guardedSafePath = async (safeRoot, target, options) => {
    await assertSafeOutputPath(safeRoot, target, options);
    if (swapped || !options.targetMayBeMissing || target !== join(dirname(target), 'candidate.png')) {
      return;
    }
    swapped = true;
    const containerPath = dirname(target);
    await rename(containerPath, `${containerPath}.creator`);
    await symlink(outside, containerPath, 'junction');
  };

  await assert.rejects(createOwnedPublicationCandidate({
    root,
    parentPath: root,
    containerPrefix: '.candidate-parent-bind-',
    sourcePath,
    expected: bytes,
    assertSafePath: guardedSafePath,
    fileIdentity,
    readCandidate: async (target) => ({
      identity: fileIdentity(await lstat(target, { bigint: true })),
      snapshot: await readFile(target)
    }),
    snapshotsMatch: (actual, expected) => Buffer.compare(actual, expected) === 0,
    syncDirectory: async () => {},
    conflict: (message) => Object.assign(new Error(message), {
      code: 'OWNED_CANDIDATE_CONFLICT'
    })
  }), { code: 'OWNED_CANDIDATE_CONFLICT' });

  assert.equal(swapped, true);
  await assert.rejects(access(escapedCandidate), { code: 'ENOENT' });
});

test('owned candidate marker never adopts an anchor replaced before creator-handle bind', {
  skip: process.platform !== 'win32'
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gallery-owned-anchor-bind-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourcePath = join(root, 'source.png');
  const bytes = Buffer.from('anchor creator identity');
  await writeFile(sourcePath, bytes);
  let externalAnchor = null;
  let externalIdentity = null;

  await assert.rejects(createOwnedPublicationCandidate({
    root,
    parentPath: root,
    containerPrefix: '.anchor-bind-',
    sourcePath,
    expected: bytes,
    assertSafePath: assertSafeOutputPath,
    fileIdentity,
    readCandidate: async (target) => ({
      identity: fileIdentity(await lstat(target, { bigint: true })),
      snapshot: await readFile(target)
    }),
    snapshotsMatch: (actual, expected) => Buffer.compare(actual, expected) === 0,
    syncDirectory: async () => {},
    conflict: (message) => Object.assign(new Error(message), {
      code: 'OWNED_CANDIDATE_CONFLICT'
    }),
    maybeFault: async (stage, payload) => {
      if (stage !== 'after_owned_candidate_marker_anchor_reserve_before_handle_bind') return;
      externalAnchor = payload.anchorPath;
      await rename(externalAnchor, `${externalAnchor}.creator`);
      await writeFile(externalAnchor, Buffer.alloc(0));
      externalIdentity = fileIdentity(await lstat(externalAnchor, { bigint: true }));
    }
  }), { code: 'OWNED_CANDIDATE_CONFLICT' });

  const retained = fileIdentity(await lstat(externalAnchor, { bigint: true }));
  assert.equal(retained.inoExact, externalIdentity.inoExact);
  assert.equal((await readFile(externalAnchor)).length, 0);
});

test('owned candidate marker never adopts a same-name replacement after exact install', {
  skip: process.platform !== 'win32'
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gallery-owned-marker-bind-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourcePath = join(root, 'source.png');
  const bytes = Buffer.from('marker rename survival');
  await writeFile(sourcePath, bytes);
  let externalMarker = null;
  let externalIdentity = null;

  await assert.rejects(createOwnedPublicationCandidate({
    root,
    parentPath: root,
    containerPrefix: '.marker-bind-',
    sourcePath,
    expected: bytes,
    assertSafePath: assertSafeOutputPath,
    fileIdentity,
    readCandidate: async (target) => ({
      identity: fileIdentity(await lstat(target, { bigint: true })),
      snapshot: await readFile(target)
    }),
    snapshotsMatch: (actual, expected) => Buffer.compare(actual, expected) === 0,
    syncDirectory: async (directory) => {
      if (externalMarker !== null || directory === root) return;
      const markerName = (await readdir(directory)).find((entry) => entry.startsWith('owner-'));
      if (!markerName) return;
      externalMarker = join(directory, markerName);
      await rename(externalMarker, `${externalMarker}.creator`);
      await writeFile(externalMarker, Buffer.alloc(0));
      externalIdentity = fileIdentity(await lstat(externalMarker, { bigint: true }));
    },
    conflict: (message) => Object.assign(new Error(message), {
      code: 'OWNED_CANDIDATE_CONFLICT'
    })
  }), { code: 'OWNED_CANDIDATE_CONFLICT' });

  const retained = fileIdentity(await lstat(externalMarker, { bigint: true }));
  assert.equal(retained.inoExact, externalIdentity.inoExact);
  assert.equal((await readFile(externalMarker)).length, 0);
});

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

test('Windows exact private rewrite retries bounded transient sharing failures', async () => {
  const delays = [];
  let attempts = 0;
  const identity = await replacePrivateFileContentsExact({
    root: 'root',
    parentPath: 'parent',
    entryName: 'candidate.png',
    expectedIdentity: { token: 'candidate' },
    sourcePath: 'source.png',
    expectedSourceIdentity: { token: 'source' }
  }, {
    platform: 'win32',
    replaceWindows: async () => {
      attempts += 1;
      if (attempts < 3) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return { token: 'written' };
    },
    waitForRetry: async (delay) => delays.push(delay),
    retryDelays: [5, 10, 20]
  });
  assert.deepEqual(identity, { token: 'written' });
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

test('Windows publication accepts changed birthtime while preserving the moved file id', {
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
  await setWindowsCreationTime(target);
  const installedInfo = await lstat(target);
  const installed = fileIdentity(await lstat(target, { bigint: true }));

  assert.equal(preparedInfo.ino, installedInfo.ino);
  assert.equal(await readFile(target, 'utf8'), 'candidate');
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

test('Windows exact directory retirement stays bound to the captured directory object', {
  skip: process.platform !== 'win32'
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'gallery-exclusive-directory-retire-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'owner-marker');
  const retired = join(root, 'owner-marker.retired');
  await mkdir(source);
  const sourceIdentity = captureFileIdentity(await lstat(source, { bigint: true }));

  await moveDirectoryNoReplace(source, retired, {
    expectedIdentity: sourceIdentity,
    root
  });
  await assert.rejects(access(source), { code: 'ENOENT' });
  const retiredIdentity = captureFileIdentity(await lstat(retired, { bigint: true }));
  await removeDirectoryExact(retired, {
    expectedIdentity: retiredIdentity,
    root
  });
  await assert.rejects(access(retired), { code: 'ENOENT' });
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

test('Windows exact move holds its target parent through the native identity handoff', {
  skip: process.platform !== 'win32'
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'gallery-exact-parent-handoff-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const targetParent = join(root, 'delivery');
  const renamedParent = join(root, 'delivery-away');
  const source = join(targetParent, '.owned', 'candidate.png');
  const target = join(targetParent, 'stable.png');
  await mkdir(dirname(source), { recursive: true });
  await writeFile(source, 'owned candidate');
  const expectedIdentity = fileIdentity(await lstat(source, { bigint: true }));

  const moving = moveFileNoReplace(source, target, {
    expectedIdentity,
    root
  });
  const deadline = Date.now() + 5_000;
  const poll = new Int32Array(new SharedArrayBuffer(4));
  while (!existsSync(target) && Date.now() < deadline) {
    Atomics.wait(poll, 0, 0, 1);
  }
  assert.equal(existsSync(target), true, 'native move never exposed its target namespace');
  let renameResult = 'renamed';
  try {
    renameSync(targetParent, renamedParent);
  } catch (error) {
    renameResult = error?.code ?? error?.message;
  }
  const movedIdentity = await moving;

  assert.notEqual(renameResult, 'renamed',
    'the target parent was renamed before the native identity reached the caller');
  assert.ok(['EACCES', 'EBUSY', 'EPERM'].includes(renameResult), renameResult);
  assert.equal(
    sameFileAcrossPublicationRename(
      expectedIdentity,
      movedIdentity ?? fileIdentity(await lstat(target, { bigint: true }))
    ),
    true
  );
  assert.equal(await readFile(target, 'utf8'), 'owned candidate');
  await assert.rejects(access(source), { code: 'ENOENT' });
  await assert.rejects(access(join(renamedParent, 'stable.png')), { code: 'ENOENT' });
});

test('Windows exact private directory creation holds its parent through creator identity handoff', {
  skip: process.platform !== 'win32'
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'gallery-private-parent-handoff-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const parent = join(root, 'owned');
  const renamedParent = join(root, 'owned-away');
  const container = join(parent, 'container');
  await mkdir(parent);
  const expectedParentIdentity = fileIdentity(await lstat(parent, { bigint: true }));

  const creating = createPrivateDirectoryNoReplace(parent, 'container', {
    root,
    expectedParentIdentity
  });
  const deadline = Date.now() + 5_000;
  const poll = new Int32Array(new SharedArrayBuffer(4));
  while (!existsSync(container) && Date.now() < deadline) {
    Atomics.wait(poll, 0, 0, 1);
  }
  assert.equal(existsSync(container), true,
    'native private creation never exposed its creator namespace');
  let renameResult = 'renamed';
  try {
    renameSync(parent, renamedParent);
  } catch (error) {
    renameResult = error?.code ?? error?.message;
  }
  const creatorIdentity = await creating;

  assert.notEqual(renameResult, 'renamed',
    'the private parent was renamed before creator identity reached the caller');
  assert.ok(['EACCES', 'EBUSY', 'EPERM'].includes(renameResult), renameResult);
  assert.equal(
    sameFileIdentity(creatorIdentity, fileIdentity(await lstat(container, { bigint: true }))),
    true
  );
  await assert.rejects(access(join(renamedParent, 'container')), { code: 'ENOENT' });
});

test('Windows exact private file creation holds its parent through creator identity handoff', {
  skip: process.platform !== 'win32'
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'gallery-private-file-handoff-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const parent = join(root, 'owned');
  const renamedParent = join(root, 'owned-away');
  const candidate = join(parent, 'candidate.png');
  await mkdir(parent);
  const expectedParentIdentity = fileIdentity(await lstat(parent, { bigint: true }));

  const creating = reservePrivateFileNoReplace(parent, 'candidate.png', {
    root,
    expectedParentIdentity
  });
  const deadline = Date.now() + 5_000;
  const poll = new Int32Array(new SharedArrayBuffer(4));
  while (!existsSync(candidate) && Date.now() < deadline) {
    Atomics.wait(poll, 0, 0, 1);
  }
  assert.equal(existsSync(candidate), true,
    'native private file creation never exposed its creator namespace');
  let renameResult = 'renamed';
  try {
    renameSync(parent, renamedParent);
  } catch (error) {
    renameResult = error?.code ?? error?.message;
  }
  const creatorIdentity = await creating;

  assert.notEqual(renameResult, 'renamed',
    'the private file parent was renamed before creator identity reached the caller');
  assert.ok(['EACCES', 'EBUSY', 'EPERM'].includes(renameResult), renameResult);
  assert.equal(
    sameFileIdentity(creatorIdentity, fileIdentity(await lstat(candidate, { bigint: true }))),
    true
  );
  assert.equal((await lstat(candidate)).size, 0);
  await assert.rejects(access(join(renamedParent, 'candidate.png')), { code: 'ENOENT' });
});

test('Windows exact private rewrite holds parent, candidate, and source ownership through handoff', {
  skip: process.platform !== 'win32'
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'gallery-private-rewrite-handoff-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const parent = join(root, 'owned');
  const renamedParent = join(root, 'owned-away');
  const candidate = join(parent, 'candidate.png');
  const source = join(root, 'blob.png');
  const replacementBytes = 'replacement candidate bytes';
  await mkdir(parent);
  await writeFile(source, replacementBytes);
  const expectedParentIdentity = fileIdentity(await lstat(parent, { bigint: true }));
  const expectedIdentity = await reservePrivateFileNoReplace(parent, 'candidate.png', {
    root,
    expectedParentIdentity
  });
  const expectedSourceIdentity = fileIdentity(await lstat(source, { bigint: true }));

  const replacing = replacePrivateFileContentsExact({
    root,
    parentPath: parent,
    entryName: 'candidate.png',
    expectedParentIdentity,
    expectedIdentity,
    sourcePath: source,
    expectedSourceIdentity
  });
  const deadline = Date.now() + 5_000;
  const poll = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < deadline) {
    try {
      if (readFileSync(candidate, 'utf8') === replacementBytes) break;
    } catch {}
    Atomics.wait(poll, 0, 0, 1);
  }
  if (readFileSync(candidate, 'utf8') !== replacementBytes) await replacing;
  assert.equal(readFileSync(candidate, 'utf8'), replacementBytes,
    'native private rewrite never exposed the completed candidate bytes');
  let renameResult = 'renamed';
  try {
    renameSync(parent, renamedParent);
  } catch (error) {
    renameResult = error?.code ?? error?.message;
  }
  const writtenIdentity = await replacing;

  assert.notEqual(renameResult, 'renamed',
    'the private parent was renamed before written identity reached the caller');
  assert.ok(['EACCES', 'EBUSY', 'EPERM'].includes(renameResult), renameResult);
  assert.equal(
    sameFileIdentity(writtenIdentity, fileIdentity(await lstat(candidate, { bigint: true }))),
    true
  );
  assert.equal(await readFile(candidate, 'utf8'), replacementBytes);
  await assert.rejects(access(join(renamedParent, 'candidate.png')), { code: 'ENOENT' });
});

test('Windows exact private rewrite preserves same-bytes candidate and source replacements', {
  skip: process.platform !== 'win32'
}, async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'gallery-private-rewrite-replacement-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const parent = join(root, 'owned');
  const candidate = join(parent, 'candidate.png');
  const source = join(root, 'blob.png');
  const sourceReplacement = join(root, 'blob-replacement.png');
  const candidateReplacement = join(parent, 'candidate-replacement.png');
  const bytes = Buffer.from('same source bytes');
  await mkdir(parent);
  await writeFile(source, bytes);
  const expectedParentIdentity = fileIdentity(await lstat(parent, { bigint: true }));
  const expectedIdentity = await reservePrivateFileNoReplace(parent, 'candidate.png', {
    root,
    expectedParentIdentity
  });
  const expectedSourceIdentity = fileIdentity(await lstat(source, { bigint: true }));

  await writeFile(candidateReplacement, Buffer.alloc(0));
  const externalCandidateIdentity = fileIdentity(
    await lstat(candidateReplacement, { bigint: true })
  );
  await rm(candidate);
  await rename(candidateReplacement, candidate);
  await assert.rejects(replacePrivateFileContentsExact({
    root,
    parentPath: parent,
    entryName: 'candidate.png',
    expectedParentIdentity,
    expectedIdentity,
    sourcePath: source,
    expectedSourceIdentity
  }), { code: 'ESOURCECHANGED' });
  const retainedCandidateIdentity = fileIdentity(await lstat(candidate, { bigint: true }));
  assert.equal(retainedCandidateIdentity.dev, externalCandidateIdentity.dev);
  assert.equal(retainedCandidateIdentity.inoExact, externalCandidateIdentity.inoExact);
  assert.equal((await lstat(candidate)).size, 0);

  await rm(candidate);
  const freshIdentity = await reservePrivateFileNoReplace(parent, 'candidate.png', {
    root,
    expectedParentIdentity
  });
  await writeFile(sourceReplacement, bytes);
  const externalSourceIdentity = fileIdentity(await lstat(sourceReplacement, { bigint: true }));
  await rm(source);
  await rename(sourceReplacement, source);
  await assert.rejects(replacePrivateFileContentsExact({
    root,
    parentPath: parent,
    entryName: 'candidate.png',
    expectedParentIdentity,
    expectedIdentity: freshIdentity,
    sourcePath: source,
    expectedSourceIdentity
  }), { code: 'ESOURCECHANGED' });
  const retainedSourceIdentity = fileIdentity(await lstat(source, { bigint: true }));
  assert.equal(retainedSourceIdentity.dev, externalSourceIdentity.dev);
  assert.equal(retainedSourceIdentity.inoExact, externalSourceIdentity.inoExact);
  assert.deepEqual(await readFile(source), bytes);
  assert.equal((await lstat(candidate)).size, 0);
});

test('Windows exact private rewrite never follows a parent junction outside its root', {
  skip: process.platform !== 'win32'
}, async (context) => {
  const base = await mkdtemp(join(tmpdir(), 'gallery-private-rewrite-junction-'));
  context.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'root');
  const outside = join(base, 'outside');
  const parent = join(root, 'owned');
  const originalParent = join(root, 'owned-original');
  const source = join(root, 'blob.png');
  const outsideCandidate = join(outside, 'candidate.png');
  await mkdir(parent, { recursive: true });
  await mkdir(outside);
  await writeFile(source, 'owned bytes');
  await writeFile(outsideCandidate, 'external bytes');
  const expectedParentIdentity = fileIdentity(await lstat(parent, { bigint: true }));
  const expectedIdentity = await reservePrivateFileNoReplace(parent, 'candidate.png', {
    root,
    expectedParentIdentity
  });
  const expectedSourceIdentity = fileIdentity(await lstat(source, { bigint: true }));
  try {
    await rename(parent, originalParent);
    await symlink(outside, parent, 'junction');
  } catch (error) {
    if (['EACCES', 'EPERM', 'UNKNOWN'].includes(error?.code)) {
      context.skip('Windows policy does not permit creating a directory junction');
      return;
    }
    throw error;
  }

  await assert.rejects(replacePrivateFileContentsExact({
    root,
    parentPath: parent,
    entryName: 'candidate.png',
    expectedParentIdentity,
    expectedIdentity,
    sourcePath: source,
    expectedSourceIdentity
  }), { code: 'ESAFEPATH' });
  assert.equal(await readFile(outsideCandidate, 'utf8'), 'external bytes');
  assert.equal((await lstat(join(originalParent, 'candidate.png'))).size, 0);
});

test('exclusive publication cannot escape through a target-parent junction swapped after revalidation', {
  skip: process.platform !== 'win32'
}, async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'exclusive-parent-handle-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, 'root');
  const targetParent = join(root, 'delivery');
  const heldParent = join(root, 'delivery-owned');
  const outside = join(directory, 'outside');
  const source = join(root, 'candidate.png');
  const target = join(targetParent, 'stable.png');
  const escaped = join(outside, 'stable.png');
  await mkdir(targetParent, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(source, 'owned candidate');
  const probe = join(root, 'junction-probe');
  try {
    await symlink(outside, probe, 'junction');
    await rm(probe);
  } catch (error) {
    if (['EPERM', 'EACCES'].includes(error?.code)) {
      context.skip('Windows policy does not permit creating a directory junction');
      return;
    }
    throw error;
  }
  const preparedIdentity = fileIdentity(await lstat(source, { bigint: true }));
  let swapped = false;

  await assert.rejects(installExclusivePublication({
    root,
    sourcePath: source,
    targetPath: target,
    preparedIdentity,
    expected: { content: 'owned candidate' },
    assertSafePath: assertSafeOutputPath,
    readSnapshot: async (path) => ({ content: await readFile(path, 'utf8') }),
    snapshotsMatch: (left, right) => left?.content === right?.content,
    fileIdentity,
    sameFileIdentity,
    sameFileAcrossPublicationRename,
    preparedIdentitySurvivesHardLink,
    unlinkSourceAnchored: async () => {},
    syncDirectory: async () => {},
    conflict: (message) => Object.assign(new Error(message), { code: 'EPUBLISH' }),
    retractPublishedTarget: async () => {},
    publicationMode: 'move',
    lstat: (path) => lstat(path, { bigint: true }),
    moveFileNoReplace: async (from, to, options) => {
      await rename(targetParent, heldParent);
      await symlink(outside, targetParent, 'junction');
      swapped = true;
      await moveFileNoReplace(from, to, options);
    },
    syncPublishedFile: async () => {}
  }), { code: 'ESAFEPATH' });

  assert.equal(swapped, true);
  assert.equal(await readFile(source, 'utf8'), 'owned candidate');
  await assert.rejects(access(escaped), { code: 'ENOENT' });
});
