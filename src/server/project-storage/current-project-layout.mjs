import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import {
  FORMAL_ASSET_CATALOG_SEGMENTS,
  PROJECT_STORAGE_LAYOUT_MARKER_OWNER,
  PROJECT_STORAGE_LAYOUT_VERSION
} from '../../../engine/scripts/lib/project-storage-layout.mjs';

const MAX_MARKER_BYTES = 64 * 1024;
const initializationsByProjectRoot = new Map();
export const CURRENT_PROJECT_LAYOUT_DIRECTORIES = Object.freeze([
  Object.freeze(['元数据']),
  Object.freeze(['单集原文']),
  Object.freeze(['出图', '配置']),
  Object.freeze(['出图', '批量重绘']),
  Object.freeze(['出图', '内置出图']),
  Object.freeze(['交付']),
  FORMAL_ASSET_CATALOG_SEGMENTS,
  Object.freeze(['.runtime', 'locks']),
  Object.freeze(['.runtime', 'transactions']),
  Object.freeze(['.runtime', 'staging']),
  Object.freeze(['.runtime', 'staging', 'prompt-branch-classification'])
]);

const lstatOrNull = async (target) => {
  try {
    return await lstat(target);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
};

const exactMarker = (value) => value !== null
  && typeof value === 'object'
  && !Array.isArray(value)
  && Object.keys(value).sort().join('\0') === 'owner\0version'
  && value.owner === PROJECT_STORAGE_LAYOUT_MARKER_OWNER;

export class CurrentProjectLayoutError extends Error {
  constructor(code, message, cause = null) {
    super(message, cause ? { cause } : undefined);
    this.name = 'CurrentProjectLayoutError';
    this.code = code;
  }
}

const fail = (code, message, cause = null) => {
  throw new CurrentProjectLayoutError(code, message, cause);
};

const inspectRoot = async (projectRootInput) => {
  const declaredRoot = resolve(projectRootInput);
  let info;
  try {
    info = await lstat(declaredRoot);
  } catch (error) {
    fail('PROJECT_STORAGE_UNAVAILABLE', '项目根不可读取', error);
  }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    fail('PROJECT_STORAGE_UNSAFE', '项目根不是安全普通目录');
  }
  try {
    return await realpath(declaredRoot);
  } catch (error) {
    fail('PROJECT_STORAGE_UNAVAILABLE', '项目根无法解析', error);
  }
};

const inspectDirectory = async (target, label) => {
  const info = await lstatOrNull(target);
  if (info === null) return null;
  if (!info.isDirectory() || info.isSymbolicLink()) {
    fail('PROJECT_STORAGE_UNSAFE', `${label}不是安全普通目录`);
  }
  return info;
};

export const inspectCurrentProjectLayoutV4 = async (projectRootInput) => {
  const projectRoot = await inspectRoot(projectRootInput);
  const cacheRoot = join(projectRoot, 'cache');
  const cacheInfo = await inspectDirectory(cacheRoot, '项目 Cache');
  if (cacheInfo === null) {
    return Object.freeze({ state: 'legacy', version: null, projectRoot });
  }
  const markerPath = join(cacheRoot, '.layout.json');
  const markerInfo = await lstatOrNull(markerPath);
  if (markerInfo === null) {
    return Object.freeze({ state: 'legacy', version: null, projectRoot });
  }
  if (!markerInfo.isFile() || markerInfo.isSymbolicLink()) {
    return Object.freeze({ state: 'unsafe', version: null, projectRoot });
  }
  if (markerInfo.size < 1 || markerInfo.size > MAX_MARKER_BYTES) {
    return Object.freeze({ state: 'legacy', version: null, projectRoot });
  }
  let marker;
  try {
    marker = JSON.parse(await readFile(markerPath, 'utf8'));
  } catch {
    return Object.freeze({ state: 'legacy', version: null, projectRoot });
  }
  if (!exactMarker(marker) || !Number.isInteger(marker.version)) {
    return Object.freeze({ state: 'legacy', version: null, projectRoot });
  }
  if (marker.version !== PROJECT_STORAGE_LAYOUT_VERSION) {
    return Object.freeze({ state: 'legacy', version: marker.version, projectRoot });
  }
  return Object.freeze({ state: 'current', version: marker.version, projectRoot });
};

export const assertCurrentProjectLayoutV4 = async (projectRootInput) => {
  const inspection = await inspectCurrentProjectLayoutV4(projectRootInput);
  if (inspection.state === 'legacy') {
    fail(
      'LEGACY_PROJECT_UNSUPPORTED',
      '旧版项目不受 1.3.0 支持，请新建项目并重新注册外部资产表'
    );
  }
  if (inspection.state !== 'current') {
    fail('PROJECT_STORAGE_UNSAFE', '项目布局标记无效或不安全');
  }
  return Object.freeze({
    migrated: false,
    recovered: false,
    deferred: false,
    layoutVersion: PROJECT_STORAGE_LAYOUT_VERSION
  });
};

const initializeCurrentProjectLayoutV4 = async (projectRoot) => {
  const cacheRoot = join(projectRoot, 'cache');
  const screenplayRoot = join(cacheRoot, 'screenplay');
  const markerPath = join(cacheRoot, '.layout.json');
  const existingMarker = await lstatOrNull(markerPath);
  if (existingMarker !== null) return assertCurrentProjectLayoutV4(projectRoot);

  const existingCache = await inspectDirectory(cacheRoot, '项目 Cache');
  if (existingCache !== null && (await readdir(cacheRoot)).length !== 0) {
    fail(
      'LEGACY_PROJECT_UNSUPPORTED',
      '未标记项目含既有数据，1.3.0 不会迁移或覆盖该项目'
    );
  }
  await mkdir(cacheRoot, { recursive: false }).catch((error) => {
    if (error?.code !== 'EEXIST') throw error;
  });
  await inspectDirectory(cacheRoot, '项目 Cache');
  await mkdir(screenplayRoot, { recursive: false });
  for (const segments of CURRENT_PROJECT_LAYOUT_DIRECTORIES) {
    await mkdir(join(screenplayRoot, ...segments), { recursive: true });
  }
  try {
    await writeFile(markerPath, `${JSON.stringify({
      version: PROJECT_STORAGE_LAYOUT_VERSION,
      owner: PROJECT_STORAGE_LAYOUT_MARKER_OWNER
    }, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
  }
  return assertCurrentProjectLayoutV4(projectRoot);
};

export const ensureCurrentProjectLayoutV4 = async (projectRootInput) => {
  const projectRoot = await inspectRoot(projectRootInput);
  const existing = initializationsByProjectRoot.get(projectRoot);
  if (existing) return existing;
  let tracked;
  tracked = initializeCurrentProjectLayoutV4(projectRoot).finally(() => {
    if (initializationsByProjectRoot.get(projectRoot) === tracked) {
      initializationsByProjectRoot.delete(projectRoot);
    }
  });
  initializationsByProjectRoot.set(projectRoot, tracked);
  return tracked;
};
