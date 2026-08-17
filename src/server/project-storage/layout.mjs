import { lstat, mkdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  PROJECT_STORAGE_LAYOUT_VERSION as CURRENT_PROJECT_STORAGE_LAYOUT_VERSION
} from '../../../engine/scripts/lib/project-storage-layout.mjs';
import { resolveScreenplayCacheRoot } from '../../../engine/scripts/lib/screenplay-storage-layout.mjs';

export const PROJECT_STORAGE_LAYOUT_VERSION = CURRENT_PROJECT_STORAGE_LAYOUT_VERSION;

const OWNER_ROOTS = Object.freeze({
  legacyCache: Object.freeze(['cache']),
  gallery: Object.freeze(['.ka', 'state', 'gallery']),
  imageRevisions: Object.freeze(['.ka', 'state', 'image-revisions']),
  builtinReferences: Object.freeze(['cache', '内置参考图']),
  metrics: Object.freeze(['.ka', 'state', 'metrics']),
  promptStudio: Object.freeze(['.ka', 'state', 'prompt-studio']),
  agentChat: Object.freeze(['.ka', 'state', 'agent-chat'])
});

const isInside = (root, target, { allowRoot = false } = {}) => {
  const offset = relative(root, target);
  if (!offset) return allowRoot;
  return offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset);
};

export class ProjectStorageLayoutError extends Error {
  constructor(code, message, cause = null) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ProjectStorageLayoutError';
    this.code = code;
  }
}

const lstatOrNull = async (target) => {
  try {
    return await lstat(target);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new ProjectStorageLayoutError('PROJECT_STORAGE_UNAVAILABLE', '项目存储目录不可用', error);
  }
};

export const projectStoragePath = (projectRoot, owner, ...segments) => {
  if (typeof projectRoot !== 'string' || !isAbsolute(projectRoot)) {
    throw new TypeError('projectRoot must be an absolute path');
  }
  const ownerRoot = OWNER_ROOTS[owner];
  if (!ownerRoot) throw new TypeError(`unknown project storage owner: ${owner}`);
  if (segments.some((segment) => typeof segment !== 'string' || !segment || segment === '.' || segment === '..')) {
    throw new TypeError('project storage segments must be non-empty safe strings');
  }
  const root = resolve(projectRoot);
  const target = join(root, ...ownerRoot, ...segments);
  if (!isInside(root, target)) throw new TypeError('project storage path escapes projectRoot');
  return target;
};

export const projectStorageOwnerRoot = (projectRoot, owner) => projectStoragePath(projectRoot, owner);

export const resolveProjectStorageOwnerRoot = async (projectRoot, owner, { create = false } = {}) => {
  const declaredRoot = resolve(projectRoot);
  const ownerRoot = OWNER_ROOTS[owner];
  if (!ownerRoot) throw new TypeError(`unknown project storage owner: ${owner}`);
  const rootInfo = await lstatOrNull(declaredRoot);
  if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink()) {
    throw new ProjectStorageLayoutError('PROJECT_STORAGE_UNSAFE', '项目根不是普通目录');
  }
  let root;
  try {
    root = await realpath(declaredRoot);
  } catch (error) {
    throw new ProjectStorageLayoutError('PROJECT_STORAGE_UNAVAILABLE', '项目根无法解析', error);
  }
  let cursor = root;
  for (const segment of ownerRoot) {
    cursor = join(cursor, segment);
    let info = await lstatOrNull(cursor);
    if (info === null) {
      if (!create) return null;
      try {
        await mkdir(cursor);
      } catch (error) {
        throw new ProjectStorageLayoutError('PROJECT_STORAGE_UNAVAILABLE', '项目存储目录无法创建', error);
      }
      info = await lstatOrNull(cursor);
    }
    if (!info?.isDirectory() || info.isSymbolicLink()) {
      throw new ProjectStorageLayoutError('PROJECT_STORAGE_UNSAFE', '项目存储路径含非普通目录');
    }
    let canonical;
    try {
      canonical = await realpath(cursor);
    } catch (error) {
      throw new ProjectStorageLayoutError('PROJECT_STORAGE_UNAVAILABLE', '项目存储目录无法解析', error);
    }
    if (!isInside(root, canonical)) {
      throw new ProjectStorageLayoutError('PROJECT_STORAGE_UNSAFE', '项目存储目录越出项目根');
    }
  }
  return realpath(cursor);
};

export const resolveProjectScreenplayRoot = async (
  projectRoot,
  { create = false, defaultLayoutVersion = null } = {}
) => {
  try {
    const target = await resolveScreenplayCacheRoot(projectRoot, { defaultLayoutVersion });
    if (create) await mkdir(target, { recursive: true });
    const info = await lstatOrNull(target);
    if (info === null && !create) return target;
    if (!info?.isDirectory() || info.isSymbolicLink()) {
      throw new ProjectStorageLayoutError('PROJECT_STORAGE_UNSAFE', '剧本存储根不是普通目录');
    }
    return await realpath(target);
  } catch (error) {
    if (error instanceof ProjectStorageLayoutError) throw error;
    throw new ProjectStorageLayoutError(
      'PROJECT_STORAGE_UNSAFE',
      '剧本存储布局无效或存在所有权冲突',
      error
    );
  }
};
