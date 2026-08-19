import { randomUUID } from 'node:crypto';
import { link, lstat, open, readdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { fail } from './errors.mjs';
import { assertSafePath, ensureSafeDirectory } from './path-safety.mjs';
import { mapWithConcurrency } from './async-pool.mjs';

const jsonText = (value) => `${JSON.stringify(value, null, 2)}\n`;

const WINDOWS_DIRECTORY_SYNC_ERRORS = new Set([
  'EACCES', 'EBADF', 'EINVAL', 'EISDIR', 'ENOTSUP', 'EPERM'
]);

export const syncGalleryDirectory = async (
  directory,
  { openImpl = open, platform = process.platform } = {}
) => {
  let handle;
  try {
    handle = await openImpl(directory, 'r');
    await handle.sync();
  } catch (error) {
    if (platform !== 'win32' || !WINDOWS_DIRECTORY_SYNC_ERRORS.has(error?.code)) throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
};

const DEFAULT_OPERATIONS = Object.freeze({
  link,
  lstat,
  open,
  rename,
  rm,
  syncDirectory: syncGalleryDirectory
});

const persistenceOperations = (overrides) => ({
  ...DEFAULT_OPERATIONS,
  ...(overrides ?? {})
});

const writeDurableTemporary = async (target, text, operations) => {
  let handle;
  try {
    handle = await operations.open(target, 'wx');
    await handle.writeFile(text, { encoding: 'utf8' });
    await handle.sync();
  } finally {
    await handle?.close().catch(() => {});
  }
};

const assertWritableTarget = async (projectRoot, target, beforeWrite, operations) => {
  await ensureSafeDirectory(projectRoot, dirname(target), { beforeCreate: beforeWrite });
  try {
    const info = await operations.lstat(target);
    if (!info.isFile() || info.isSymbolicLink()) {
      fail('GALLERY_PATH_UNSAFE', '图库数据目标不是安全文件', { status: 409 });
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
};

export const writeJsonAtomic = async (
  projectRoot,
  target,
  value,
  { beforeWrite = null, operations: operationOverrides = null } = {}
) => {
  const operations = persistenceOperations(operationOverrides);
  await assertWritableTarget(projectRoot, target, beforeWrite, operations);
  const temporary = join(dirname(target), `.${randomUUID()}.tmp`);
  try {
    if (beforeWrite) await beforeWrite();
    await writeDurableTemporary(temporary, jsonText(value), operations);
    await assertSafePath(projectRoot, temporary, { type: 'file' });
    if (beforeWrite) await beforeWrite();
    await operations.rename(temporary, target);
    await assertSafePath(projectRoot, target, { type: 'file' });
    await operations.syncDirectory(dirname(target));
  } finally {
    await operations.rm(temporary, { force: true }).catch(() => {});
  }
};

export const writeJsonImmutable = async (
  projectRoot,
  target,
  value,
  { beforeWrite = null, operations: operationOverrides = null } = {}
) => {
  const operations = persistenceOperations(operationOverrides);
  await assertWritableTarget(projectRoot, target, beforeWrite, operations);
  try {
    const info = await operations.lstat(target);
    if (info.isFile() && !info.isSymbolicLink()) {
      await operations.syncDirectory(dirname(target));
      return false;
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const temporary = join(dirname(target), `.${randomUUID()}.tmp`);
  try {
    if (beforeWrite) await beforeWrite();
    await writeDurableTemporary(temporary, jsonText(value), operations);
    await assertSafePath(projectRoot, temporary, { type: 'file' });
    try {
      if (beforeWrite) await beforeWrite();
      await operations.link(temporary, target);
      await assertSafePath(projectRoot, target, { type: 'file' });
      await operations.syncDirectory(dirname(target));
      return true;
    } catch (error) {
      if (error?.code === 'EEXIST') {
        await assertSafePath(projectRoot, target, { type: 'file' });
        await operations.syncDirectory(dirname(target));
        return false;
      }
      throw error;
    }
  } finally {
    await operations.rm(temporary, { force: true }).catch(() => {});
  }
};

export const listSafeFiles = async (projectRoot, directory, { optional = false } = {}) => {
  let entries;
  try {
    await assertSafePath(projectRoot, directory, { type: 'directory' });
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (optional && error?.code === 'GALLERY_PATH_MISSING') return [];
    throw error;
  }
  const inspected = await mapWithConcurrency(entries, 16, async (entry) => {
    const target = join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      fail('GALLERY_PATH_UNSAFE', '图库扫描目录不得包含符号链接或目录联接', { status: 409 });
    }
    if (entry.isFile()) {
      await assertSafePath(projectRoot, target, { type: 'file' });
      return { name: entry.name, path: target };
    } else if (entry.isDirectory()) {
      await assertSafePath(projectRoot, target, { type: 'directory' });
    }
    return null;
  });
  return inspected.filter(Boolean);
};
