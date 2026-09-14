import { lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

import { MAX_GALLERY_IMAGE_BYTES, MAX_GALLERY_JSON_BYTES } from './constants.mjs';
import { fail } from './errors.mjs';
import { inspectPng } from './png.mjs';

const isInside = (root, target, { allowRoot = false } = {}) => {
  const offset = relative(root, target);
  if (!offset) return allowRoot;
  return offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset);
};

const recordFileOperation = (observer, operation) => {
  if (observer) observer(operation);
};

const lstatOptional = async (target, observer = null) => {
  try {
    recordFileOperation(observer, 'lstat');
    return await lstat(target);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
};

export const rootFromResolution = (value) => {
  const candidate = typeof value === 'string' ? value : value?.rootPath;
  if (typeof candidate !== 'string' || !isAbsolute(candidate)) {
    fail('PROJECT_ROOT_UNAVAILABLE', '无法解析项目运行目录', { status: 503 });
  }
  return resolve(candidate);
};

const inodeIdentity = (info) => {
  if (typeof info?.dev !== 'bigint' || typeof info?.ino !== 'bigint'
    || info.dev < 0n || info.ino <= 0n) return null;
  return `${info.dev}:${info.ino}`;
};

const stableDirectoryIdentity = (info) => {
  const inode = inodeIdentity(info);
  if (!inode || typeof info?.birthtimeNs !== 'bigint' || info.birthtimeNs <= 0n) return null;
  return `${inode}:${info.birthtimeNs}`;
};

export const identifyCanonicalProjectRoot = async (candidate, { onFileOperation = null } = {}) => {
  try {
    recordFileOperation(onFileOperation, 'lstat');
    const info = await lstat(candidate, { bigint: true });
    recordFileOperation(onFileOperation, 'realpath');
    const canonical = await realpath(candidate);
    recordFileOperation(onFileOperation, 'lstat');
    const verified = await lstat(canonical, { bigint: true });
    if (!info.isDirectory() || info.isSymbolicLink()
      || !verified.isDirectory() || verified.isSymbolicLink()) {
      fail('PROJECT_ROOT_UNSAFE', '项目运行目录不安全', { status: 409 });
    }
    const initialInode = inodeIdentity(info);
    const verifiedInode = inodeIdentity(verified);
    if (initialInode && verifiedInode && initialInode !== verifiedInode) {
      fail('PROJECT_ROOT_UNAVAILABLE', '项目运行目录在解析期间发生变化', { status: 503 });
    }
    const initialIdentity = stableDirectoryIdentity(info);
    const verifiedIdentity = stableDirectoryIdentity(verified);
    const rootIdentity = initialIdentity && initialIdentity === verifiedIdentity
      ? initialIdentity
      : null;
    return Object.freeze({ projectRoot: canonical, rootIdentity });
  } catch (error) {
    if (error?.code || error?.name === 'GalleryServiceError') {
      if (error?.name === 'GalleryServiceError') throw error;
    }
    fail('PROJECT_ROOT_UNAVAILABLE', '项目运行目录不可用', { status: 503, cause: error });
  }
};

export const canonicalProjectRoot = async (candidate) => (
  (await identifyCanonicalProjectRoot(candidate)).projectRoot
);

export const normalizeProjectRelativePath = (value) => {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
    fail('GALLERY_PATH_UNSAFE', '图库图片路径无效', { status: 409 });
  }
  const normalizedSeparators = value.trim().replaceAll('\\', '/');
  if (normalizedSeparators.startsWith('/') || /^[A-Za-z]:/u.test(normalizedSeparators)) {
    fail('GALLERY_PATH_UNSAFE', '图库图片路径不得为绝对路径', { status: 409 });
  }
  const parts = normalizedSeparators.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) {
    fail('GALLERY_PATH_UNSAFE', '图库图片路径包含不安全片段', { status: 409 });
  }
  return parts.join('/');
};

export const projectPath = (projectRoot, relativePath) => {
  const normalized = normalizeProjectRelativePath(relativePath);
  const target = resolve(projectRoot, ...normalized.split('/'));
  if (!isInside(projectRoot, target)) {
    fail('GALLERY_PATH_UNSAFE', '图库图片路径越出当前项目', { status: 409 });
  }
  return { absolute: target, relative: normalized };
};

export const assertSafePath = async (
  projectRoot,
  target,
  { type = null, mayBeMissing = false, allowRoot = false, onFileOperation = null } = {}
) => {
  const resolved = resolve(target);
  if (!isInside(projectRoot, resolved, { allowRoot })) {
    fail('GALLERY_PATH_UNSAFE', '图库路径越出当前项目', { status: 409 });
  }
  let cursor = projectRoot;
  const parts = relative(projectRoot, resolved).split(sep).filter(Boolean);
  for (let index = 0; index < parts.length; index += 1) {
    cursor = join(cursor, parts[index]);
    const info = await lstatOptional(cursor, onFileOperation);
    if (!info) {
      if (mayBeMissing) return resolved;
      fail('GALLERY_PATH_MISSING', '图库路径不存在', { status: 404 });
    }
    if (info.isSymbolicLink()) {
      fail('GALLERY_PATH_UNSAFE', '图库路径不得包含符号链接或目录联接', { status: 409 });
    }
    if (index < parts.length - 1 && !info.isDirectory()) {
      fail('GALLERY_PATH_UNSAFE', '图库路径中间项不是目录', { status: 409 });
    }
    if (index === parts.length - 1) {
      if (type === 'file' && !info.isFile()) {
        fail('GALLERY_PATH_UNSAFE', '图库图片不是普通文件', { status: 409 });
      }
      if (type === 'directory' && !info.isDirectory()) {
        fail('GALLERY_PATH_UNSAFE', '图库路径不是目录', { status: 409 });
      }
    }
  }
  return resolved;
};

export const ensureSafeDirectory = async (
  projectRoot,
  target,
  { beforeCreate = null } = {}
) => {
  const resolved = resolve(target);
  if (!isInside(projectRoot, resolved)) {
    fail('GALLERY_PATH_UNSAFE', '图库目录越出当前项目', { status: 409 });
  }
  let cursor = projectRoot;
  for (const part of relative(projectRoot, resolved).split(sep).filter(Boolean)) {
    cursor = join(cursor, part);
    const info = await lstatOptional(cursor);
    if (info) {
      if (!info.isDirectory() || info.isSymbolicLink()) {
        fail('GALLERY_PATH_UNSAFE', '图库目录链包含不安全节点', { status: 409 });
      }
      continue;
    }
    if (beforeCreate) await beforeCreate();
    try {
      await mkdir(cursor);
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
    await assertSafePath(projectRoot, cursor, { type: 'directory' });
  }
  return resolved;
};

export const readSafeJson = async (
  projectRoot,
  target,
  { optional = false, onFileOperation = null } = {}
) => {
  const info = await lstatOptional(target, onFileOperation);
  if (!info) {
    if (optional) return null;
    fail('GALLERY_DATA_MISSING', '图库数据不存在', { status: 404 });
  }
  await assertSafePath(projectRoot, target, { type: 'file', onFileOperation });
  if (info.size <= 0 || info.size > MAX_GALLERY_JSON_BYTES) {
    fail('GALLERY_DATA_UNSAFE', '图库 JSON 大小无效', { status: 409 });
  }
  recordFileOperation(onFileOperation, 'readFile');
  const raw = await readFile(target, 'utf8');
  if (Buffer.byteLength(raw, 'utf8') !== info.size) {
    fail('GALLERY_DATA_CHANGED', '图库 JSON 在读取期间发生变化', { status: 409 });
  }
  try {
    return JSON.parse(raw);
  } catch {
    fail('GALLERY_DATA_INVALID', '图库 JSON 结构损坏', { status: 409 });
  }
};

export const readVerifiedPng = async (projectRoot, relativePath, { expected = null } = {}) => {
  const location = projectPath(projectRoot, relativePath);
  const info = await lstatOptional(location.absolute);
  if (!info) fail('GALLERY_IMAGE_NOT_FOUND', '图库图片不存在', { status: 404 });
  await assertSafePath(projectRoot, location.absolute, { type: 'file' });
  if (info.size <= 0 || info.size > MAX_GALLERY_IMAGE_BYTES) {
    fail('INVALID_GALLERY_IMAGE', '图库图片大小无效', { status: 422 });
  }
  const bytes = await readFile(location.absolute);
  if (bytes.length !== info.size) {
    fail('GALLERY_IMAGE_CHANGED', '图库图片在读取期间发生变化', { status: 409 });
  }
  const snapshot = inspectPng(bytes);
  if (expected && (snapshot.size !== expected.size || snapshot.sha256 !== expected.sha256)) {
    fail('GALLERY_IMAGE_CHANGED', '图库图片与不可变回执不一致', { status: 409 });
  }
  return Object.freeze({ bytes, snapshot, ...location, mtimeMs: info.mtimeMs });
};
