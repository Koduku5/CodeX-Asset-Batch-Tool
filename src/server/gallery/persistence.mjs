import { randomUUID } from 'node:crypto';
import { link, lstat, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { fail } from './errors.mjs';
import { assertSafePath, ensureSafeDirectory } from './path-safety.mjs';

const jsonText = (value) => `${JSON.stringify(value, null, 2)}\n`;

const assertWritableTarget = async (projectRoot, target, beforeWrite) => {
  await ensureSafeDirectory(projectRoot, dirname(target), { beforeCreate: beforeWrite });
  try {
    const info = await lstat(target);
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
  { beforeWrite = null } = {}
) => {
  await assertWritableTarget(projectRoot, target, beforeWrite);
  const temporary = join(dirname(target), `.${randomUUID()}.tmp`);
  try {
    if (beforeWrite) await beforeWrite();
    await writeFile(temporary, jsonText(value), { encoding: 'utf8', flag: 'wx' });
    await assertSafePath(projectRoot, temporary, { type: 'file' });
    if (beforeWrite) await beforeWrite();
    await rename(temporary, target);
    await assertSafePath(projectRoot, target, { type: 'file' });
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
};

export const writeJsonImmutable = async (
  projectRoot,
  target,
  value,
  { beforeWrite = null } = {}
) => {
  await assertWritableTarget(projectRoot, target, beforeWrite);
  try {
    const info = await lstat(target);
    if (info.isFile() && !info.isSymbolicLink()) return false;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const temporary = join(dirname(target), `.${randomUUID()}.tmp`);
  try {
    if (beforeWrite) await beforeWrite();
    await writeFile(temporary, jsonText(value), { encoding: 'utf8', flag: 'wx' });
    await assertSafePath(projectRoot, temporary, { type: 'file' });
    try {
      if (beforeWrite) await beforeWrite();
      await link(temporary, target);
      await assertSafePath(projectRoot, target, { type: 'file' });
      return true;
    } catch (error) {
      if (error?.code === 'EEXIST') return false;
      throw error;
    }
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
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
  const files = [];
  for (const entry of entries) {
    const target = join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      fail('GALLERY_PATH_UNSAFE', '图库扫描目录不得包含符号链接或目录联接', { status: 409 });
    }
    if (entry.isFile()) {
      await assertSafePath(projectRoot, target, { type: 'file' });
      files.push({ name: entry.name, path: target });
    } else if (entry.isDirectory()) {
      await assertSafePath(projectRoot, target, { type: 'directory' });
    }
  }
  return files;
};
