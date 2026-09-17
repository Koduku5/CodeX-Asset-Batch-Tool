import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  PROJECT_STORAGE_LAYOUT_VERSION as CURRENT_PROJECT_STORAGE_LAYOUT_VERSION
} from '../../../engine/scripts/lib/project-storage-layout.mjs';
import { resolveScreenplayCacheRoot } from '../../../engine/scripts/lib/screenplay-storage-layout.mjs';
import {
  createProjectPathAuthority,
  ProjectPathAuthorityError
} from './path-authority.mjs';

export const PROJECT_STORAGE_LAYOUT_VERSION = CURRENT_PROJECT_STORAGE_LAYOUT_VERSION;

const OWNER_ROOTS = Object.freeze({
  legacyCache: Object.freeze(['cache']),
  gallery: Object.freeze(['.ka', 'state', 'gallery']),
  imageRevisions: Object.freeze(['.ka', 'state', 'image-revisions']),
  builtinReferences: Object.freeze(['cache', '内置参考图']),
  metrics: Object.freeze(['.ka', 'state', 'metrics']),
  promptStudio: Object.freeze(['.ka', 'state', 'prompt-studio'])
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

const translatePathError = (error, message) => {
  if (!(error instanceof ProjectPathAuthorityError)) throw error;
  const unsafe = error.code === 'PROJECT_ROOT_UNSAFE'
    || error.code === 'PROJECT_ROOT_CHANGED'
    || error.code === 'PROJECT_PATH_UNSAFE'
    || error.code === 'PROJECT_PATH_CHANGED';
  throw new ProjectStorageLayoutError(
    unsafe ? 'PROJECT_STORAGE_UNSAFE' : 'PROJECT_STORAGE_UNAVAILABLE',
    message,
    error
  );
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
  const ownerRoot = OWNER_ROOTS[owner];
  if (!ownerRoot) throw new TypeError(`unknown project storage owner: ${owner}`);
  let authority;
  try {
    authority = await createProjectPathAuthority(projectRoot);
  } catch (error) {
    if (!(error instanceof ProjectPathAuthorityError)) throw error;
    const unsafe = error.code === 'PROJECT_ROOT_UNSAFE' || error.code === 'PROJECT_ROOT_CHANGED';
    throw new ProjectStorageLayoutError(
      unsafe ? 'PROJECT_STORAGE_UNSAFE' : 'PROJECT_STORAGE_UNAVAILABLE',
      unsafe ? '项目根不是普通目录' : '项目根无法解析',
      error
    );
  }
  const target = join(authority.projectRoot, ...ownerRoot);
  try {
    if (create) return await authority.ensureDirectory(target);
    return await authority.existingDirectory(target);
  } catch (error) {
    if (error instanceof ProjectPathAuthorityError && error.code === 'PROJECT_PATH_MISSING') {
      return null;
    }
    if (!(error instanceof ProjectPathAuthorityError)) throw error;
    const unsafe = error.code === 'PROJECT_ROOT_UNSAFE'
      || error.code === 'PROJECT_ROOT_CHANGED'
      || error.code === 'PROJECT_PATH_UNSAFE'
      || error.code === 'PROJECT_PATH_CHANGED';
    throw new ProjectStorageLayoutError(
      unsafe ? 'PROJECT_STORAGE_UNSAFE' : 'PROJECT_STORAGE_UNAVAILABLE',
      unsafe ? '项目存储路径含非普通目录' : '项目存储目录不可用',
      error
    );
  }
};

export const resolveProjectScreenplayRoot = async (
  projectRoot,
  { create = false, defaultLayoutVersion = null } = {}
) => {
  try {
    const authority = await createProjectPathAuthority(projectRoot);
    const target = await resolveScreenplayCacheRoot(authority.projectRoot, { defaultLayoutVersion });
    if (create) return await authority.ensureDirectory(target);
    try {
      return await authority.existingDirectory(target);
    } catch (error) {
      if (error instanceof ProjectPathAuthorityError && error.code === 'PROJECT_PATH_MISSING') {
        return target;
      }
      throw error;
    }
  } catch (error) {
    if (error instanceof ProjectStorageLayoutError) throw error;
    if (error instanceof ProjectPathAuthorityError) {
      return translatePathError(error, '剧本存储布局不安全');
    }
    throw new ProjectStorageLayoutError(
      'PROJECT_STORAGE_UNSAFE',
      '剧本存储布局无效或存在所有权冲突',
      error
    );
  }
};
