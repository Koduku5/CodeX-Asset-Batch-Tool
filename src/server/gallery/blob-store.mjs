import { constants as fsConstants } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  open,
  rename,
  rm,
  rmdir
} from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join, relative, sep } from 'node:path';

import { fail } from './errors.mjs';
import { syncGalleryDirectory } from './persistence.mjs';
import {
  assertSafePath,
  ensureSafeDirectory,
  projectPath,
  readVerifiedPng
} from './path-safety.mjs';
import { fileIdentity, sameFileIdentity } from './publication-identity.mjs';
import { makeGalleryBlobPath } from './receipt-contracts.mjs';

const LOCK_STALE_MS = 5 * 60 * 1000;
const LOCK_WAIT_ATTEMPTS = 1_200;
const LOCK_WAIT_MS = 25;

const pause = () => new Promise((resolve) => setTimeout(resolve, LOCK_WAIT_MS));

const lstatOptional = async (target) => {
  try {
    return await lstat(target);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
};

const assertSnapshotMatches = (actual, expected) => {
  if (actual.sha256 !== expected.sha256
    || actual.size !== expected.size
    || actual.width !== expected.width
    || actual.height !== expected.height) {
    fail('GALLERY_BLOB_CONFLICT', '图库不可变 blob 与回执文件指纹不一致', { status: 409 });
  }
};

export const readGalleryBlob = async (projectRoot, expected) => {
  const blobPath = makeGalleryBlobPath(expected.sha256);
  const target = projectPath(projectRoot, blobPath).absolute;
  let beforeIdentity;
  try {
    beforeIdentity = fileIdentity(await lstat(target, { bigint: true }));
  } catch (error) {
    if (error?.code === 'ENOENT') {
      fail('GALLERY_IMAGE_NOT_FOUND', '图库图片不存在', { status: 404 });
    }
    throw error;
  }
  const verified = await readVerifiedPng(projectRoot, blobPath, { expected });
  const identity = fileIdentity(await lstat(target, { bigint: true }));
  if (!sameFileIdentity(beforeIdentity, identity)) {
    fail('GALLERY_IMAGE_CHANGED', '图库 blob 在校验期间发生变化', { status: 409 });
  }
  assertSnapshotMatches(verified.snapshot, expected);
  return Object.freeze({ ...verified, blobPath, identity });
};

const readExistingBlob = async (projectRoot, expected) => {
  try {
    return await readGalleryBlob(projectRoot, expected);
  } catch (error) {
    if (error?.code === 'GALLERY_IMAGE_NOT_FOUND') return null;
    if (['INVALID_GALLERY_IMAGE', 'GALLERY_IMAGE_CHANGED'].includes(error?.code)) {
      fail('GALLERY_BLOB_CONFLICT', '图库不可变 blob 已存在但内容损坏', {
        status: 409,
        cause: error
      });
    }
    throw error;
  }
};

const acquireInstallLock = async (projectRoot, target, expected, beforeWrite) => {
  const lockPath = `${target}.install.lock`;
  for (let attempt = 0; attempt < LOCK_WAIT_ATTEMPTS; attempt += 1) {
    if (await readExistingBlob(projectRoot, expected)) return { acquired: false, lockPath };
    try {
      if (beforeWrite) await beforeWrite();
      await mkdir(lockPath);
      await assertSafePath(projectRoot, lockPath, { type: 'directory' });
      return { acquired: true, lockPath };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
    const lockInfo = await lstatOptional(lockPath);
    if (!lockInfo) continue;
    if (!lockInfo.isDirectory() || lockInfo.isSymbolicLink()) {
      fail('GALLERY_PATH_UNSAFE', '图库 blob 安装锁不是安全目录', { status: 409 });
    }
    if (Date.now() - lockInfo.mtimeMs > LOCK_STALE_MS) {
      try {
        if (beforeWrite) await beforeWrite();
        await rmdir(lockPath);
        continue;
      } catch (error) {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error?.code)) throw error;
      }
    }
    await pause();
  }
  fail('GALLERY_BLOB_BUSY', '图库 blob 正由另一个进程安装，请稍后重试', { status: 503 });
};

export const installGalleryBlob = async (
  projectRoot,
  sourceRelativePath,
  expected,
  { beforeWrite = null, syncDirectory = syncGalleryDirectory } = {}
) => {
  const blobPath = makeGalleryBlobPath(expected.sha256);
  const target = projectPath(projectRoot, blobPath).absolute;
  await ensureSafeDirectory(projectRoot, dirname(target), { beforeCreate: beforeWrite });
  const existing = await readExistingBlob(projectRoot, expected);
  if (existing) {
    await syncDirectory(dirname(target));
    return Object.freeze({ ...existing, reused: true });
  }

  const lock = await acquireInstallLock(projectRoot, target, expected, beforeWrite);
  if (!lock.acquired) {
    const reused = await readGalleryBlob(projectRoot, expected);
    await syncDirectory(dirname(target));
    return Object.freeze({ ...reused, reused: true });
  }

  const temporary = join(dirname(target), `.${expected.sha256}.${randomUUID()}.tmp`);
  try {
    const source = await readVerifiedPng(projectRoot, sourceRelativePath, { expected });
    assertSnapshotMatches(source.snapshot, expected);
    const raced = await readExistingBlob(projectRoot, expected);
    if (raced) {
      await syncDirectory(dirname(target));
      return Object.freeze({ ...raced, reused: true });
    }

    if (beforeWrite) await beforeWrite();
    await copyFile(source.absolute, temporary, fsConstants.COPYFILE_EXCL);
    await assertSafePath(projectRoot, temporary, { type: 'file' });
    let handle;
    try {
      handle = await open(temporary, 'r+');
      await handle.sync();
    } finally {
      await handle?.close().catch(() => {});
    }
    const temporaryRelative = relative(projectRoot, temporary).split(sep).join('/');
    const copied = await readVerifiedPng(projectRoot, temporaryRelative, { expected });
    assertSnapshotMatches(copied.snapshot, expected);

    const beforeRename = await readExistingBlob(projectRoot, expected);
    if (beforeRename) {
      await syncDirectory(dirname(target));
      return Object.freeze({ ...beforeRename, reused: true });
    }
    if (beforeWrite) await beforeWrite();
    await rename(temporary, target);
    await assertSafePath(projectRoot, target, { type: 'file' });
    await syncDirectory(dirname(target));
    const installed = await readGalleryBlob(projectRoot, expected);
    return Object.freeze({ ...installed, reused: false });
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
    await rmdir(lock.lockPath).catch(() => {});
  }
};
