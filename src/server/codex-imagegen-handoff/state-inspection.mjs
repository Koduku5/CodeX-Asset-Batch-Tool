import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';

import { PROJECT_ID_PATTERN } from '../project-root-index.mjs';
import {
  MAX_STATE_BYTES,
  CodexImagegenHandoffError,
  fail,
  isObject
} from './contracts.mjs';

const pathNameEquals = (left, right) => process.platform === 'win32'
  ? left.toLocaleLowerCase('en-US') === right.toLocaleLowerCase('en-US')
  : left === right;

const isDirectChild = (parent, target, expectedName) => {
  const child = relative(parent, target);
  return Boolean(child)
    && !child.startsWith('..')
    && !isAbsolute(child)
    && !child.includes('/')
    && !child.includes('\\')
    && pathNameEquals(child, expectedName);
};

const sameIdentity = (left, right) => left.dev === right.dev
  && left.ino === right.ino
  && left.birthtimeMs === right.birthtimeMs;

const sameSnapshot = (left, right) => sameIdentity(left, right)
  && left.size === right.size
  && left.mtimeMs === right.mtimeMs;

const isWithin = (root, target) => {
  const offset = relative(root, target);
  return Boolean(offset)
    && offset !== '..'
    && !offset.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)
    && !isAbsolute(offset);
};

const missing = (error) => error?.code === 'ENOENT' || error?.code === 'ENOTDIR';

export const inspectDirectory = async (parent, expectedName, { required = true } = {}) => {
  const candidate = resolve(parent, expectedName);
  let found = false;
  try {
    const info = await lstat(candidate);
    found = true;
    if (info.isSymbolicLink() || !info.isDirectory()) {
      fail('STATE_PATH_UNSAFE', '项目状态目录不安全', { status: 403 });
    }
    const canonical = await realpath(candidate);
    if (!isDirectChild(parent, canonical, expectedName)) {
      fail('STATE_PATH_UNSAFE', '项目状态目录不安全', { status: 403 });
    }
    return Object.freeze({ path: canonical, identity: info });
  } catch (error) {
    if (!required && !found && missing(error)) return null;
    if (error instanceof CodexImagegenHandoffError) throw error;
    fail('STATE_UNAVAILABLE', '项目状态目录不可读取', { status: 503, cause: error });
  }
};

export const inspectDirectFile = async (parent, target, {
  required = true,
  maxBytes = MAX_STATE_BYTES,
  read = true
} = {}) => {
  const candidate = resolve(target);
  if (!isWithin(parent, candidate)) {
    fail('STATE_FILE_UNSAFE', '项目状态文件越出项目边界', { status: 403 });
  }
  let found = false;
  try {
    const before = await lstat(candidate);
    found = true;
    if (before.isSymbolicLink() || !before.isFile() || before.size > maxBytes) {
      fail('STATE_FILE_UNSAFE', '项目状态文件不安全或超过读取上限', { status: 403 });
    }
    const canonical = await realpath(candidate);
    if (!isWithin(parent, canonical) || !pathNameEquals(resolve(candidate), resolve(canonical))) {
      fail('STATE_FILE_UNSAFE', '项目状态文件越出项目边界', { status: 403 });
    }
    const contents = read ? await readFile(candidate, 'utf8') : null;
    const after = await lstat(candidate);
    const verifiedCanonical = await realpath(candidate);
    if (
      after.isSymbolicLink()
      || !after.isFile()
      || !sameSnapshot(before, after)
      || !isWithin(parent, verifiedCanonical)
      || !pathNameEquals(resolve(candidate), resolve(verifiedCanonical))
      || !pathNameEquals(canonical, verifiedCanonical)
    ) {
      fail('STATE_CHANGED_DURING_READ', '项目状态在检查期间发生变化，请重试', { status: 409 });
    }
    return Object.freeze({ contents, info: after });
  } catch (error) {
    if (!required && !found && missing(error)) return null;
    if (error instanceof CodexImagegenHandoffError) throw error;
    fail('STATE_UNAVAILABLE', '项目状态文件不可读取', { status: 503, cause: error });
  }
};

export const verifyDirectFileSnapshot = async (parent, target, snapshot, options = {}) => {
  const current = await inspectDirectFile(parent, target, { ...options, required: true, read: false });
  if (!sameSnapshot(snapshot.info, current.info)) {
    fail('STATE_CHANGED_DURING_READ', '项目状态在检查期间发生变化，请重试', { status: 409 });
  }
};

export const parseJsonFile = (file, label) => {
  try {
    const parsed = JSON.parse(file.contents);
    if (!isObject(parsed)) fail('STATE_INVALID', `${label}结构无效`);
    return parsed;
  } catch (error) {
    if (error instanceof CodexImagegenHandoffError) throw error;
    fail('STATE_INVALID', `${label}无法安全解析`, { cause: error });
  }
};

export const validateProjectRoot = async (projectId, resolveProjectRoot) => {
  if (typeof projectId !== 'string' || !PROJECT_ID_PATTERN.test(projectId)) {
    fail('INVALID_PROJECT_ID', 'projectId 无效', { status: 400 });
  }
  let resolution;
  try {
    resolution = await resolveProjectRoot(projectId);
  } catch (error) {
    fail('PROJECT_ROOT_UNAVAILABLE', '项目根不可用', { status: 404, cause: error });
  }
  if (resolution?.metadata?.projectId !== undefined && resolution.metadata.projectId !== projectId) {
    fail('PROJECT_ROOT_UNSAFE', '项目根与 projectId 不一致', { status: 403 });
  }
  if (resolution?.metadata?.storageMode !== undefined && resolution.metadata.storageMode !== 'isolated-project') {
    fail('PROJECT_NOT_ISOLATED', '内置出图交接只接受隔离项目', { status: 403 });
  }
  const candidate = typeof resolution === 'string' ? resolution : resolution?.rootPath;
  if (typeof candidate !== 'string' || !isAbsolute(candidate)) {
    fail('PROJECT_ROOT_UNAVAILABLE', '项目根不可用', { status: 503 });
  }
  try {
    const info = await lstat(candidate);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      fail('PROJECT_ROOT_UNSAFE', '项目根不安全', { status: 403 });
    }
    const canonical = await realpath(candidate);
    return Object.freeze({
      path: canonical,
      identity: info,
      displayName: typeof resolution?.metadata?.displayName === 'string'
        && resolution.metadata.displayName.trim()
        ? resolution.metadata.displayName.trim()
        : projectId
    });
  } catch (error) {
    if (error instanceof CodexImagegenHandoffError) throw error;
    fail('PROJECT_ROOT_UNAVAILABLE', '项目根不可读取', { status: 503, cause: error });
  }
};

export const verifyDirectoryIdentity = async ({ path, identity }, code, message) => {
  try {
    const current = await lstat(path);
    const canonical = await realpath(path);
    if (
      current.isSymbolicLink()
      || !current.isDirectory()
      || !sameIdentity(identity, current)
      || !pathNameEquals(path, canonical)
    ) {
      fail(code, message, { status: 409 });
    }
  } catch (error) {
    if (error instanceof CodexImagegenHandoffError) throw error;
    fail(code, message, { status: 409, cause: error });
  }
};
