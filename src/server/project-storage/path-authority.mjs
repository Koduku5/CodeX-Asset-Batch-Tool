import { lstat, mkdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export class ProjectPathAuthorityError extends Error {
  constructor(code, message, cause = null) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ProjectPathAuthorityError';
    this.code = code;
  }
}

const fail = (code, message, cause = null) => {
  throw new ProjectPathAuthorityError(code, message, cause);
};

const resolutionPath = (value) => {
  const candidate = typeof value === 'string' ? value : value?.rootPath;
  if (typeof candidate !== 'string' || !isAbsolute(candidate)) {
    fail('PROJECT_ROOT_UNAVAILABLE', '无法解析项目运行目录');
  }
  return resolve(candidate);
};

const samePath = (left, right) => process.platform === 'win32'
  ? String(left).toLocaleLowerCase('en-US') === String(right).toLocaleLowerCase('en-US')
  : left === right;

const isInside = (root, target, { allowRoot = false } = {}) => {
  const offset = relative(root, target);
  if (!offset) return allowRoot;
  return offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset);
};

const identityOf = (info) => {
  if (typeof info?.dev !== 'bigint' || typeof info?.ino !== 'bigint'
    || info.dev < 0n || info.ino <= 0n) return null;
  return `${info.dev}:${info.ino}`;
};

const sameIdentity = (left, right) => {
  const leftIdentity = identityOf(left);
  const rightIdentity = identityOf(right);
  return leftIdentity === null || rightIdentity === null || leftIdentity === rightIdentity;
};

const lstatOrNull = async (target) => {
  try {
    return await lstat(target, { bigint: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    fail('PROJECT_PATH_UNAVAILABLE', '项目路径暂时不可用', error);
  }
};

const identifyRoot = async (resolution) => {
  const declared = resolutionPath(resolution);
  try {
    const initial = await lstat(declared, { bigint: true });
    if (!initial.isDirectory() || initial.isSymbolicLink()) {
      fail('PROJECT_ROOT_UNSAFE', '项目运行目录不是普通目录');
    }
    const canonical = await realpath(declared);
    const verified = await lstat(canonical, { bigint: true });
    if (!verified.isDirectory() || verified.isSymbolicLink() || !sameIdentity(initial, verified)) {
      fail('PROJECT_ROOT_CHANGED', '项目运行目录在解析期间发生变化');
    }
    return Object.freeze({ path: canonical, identity: identityOf(verified) });
  } catch (error) {
    if (error instanceof ProjectPathAuthorityError) throw error;
    fail('PROJECT_ROOT_UNAVAILABLE', '项目运行目录不可用', error);
  }
};

export const createProjectPathAuthority = async (resolution) => {
  const root = await identifyRoot(resolution);

  const assertCurrent = async () => {
    let current;
    try {
      current = await lstat(root.path, { bigint: true });
    } catch (error) {
      fail('PROJECT_ROOT_CHANGED', '项目运行目录已被替换或移除', error);
    }
    if (!current.isDirectory() || current.isSymbolicLink()
      || (root.identity !== null && identityOf(current) !== root.identity)) {
      fail('PROJECT_ROOT_CHANGED', '项目运行目录已被替换或移除');
    }
    return root.path;
  };

  const inspect = async (target, { kind, missing }) => {
    await assertCurrent();
    const resolved = resolve(target);
    const allowRoot = kind === 'directory';
    if (!isInside(root.path, resolved, { allowRoot })) {
      fail('PROJECT_PATH_UNSAFE', '项目路径越出当前项目');
    }
    if (samePath(root.path, resolved)) return root.path;

    const segments = relative(root.path, resolved).split(sep).filter(Boolean);
    let cursor = root.path;
    for (let index = 0; index < segments.length; index += 1) {
      cursor = join(cursor, segments[index]);
      const isTarget = index === segments.length - 1;
      const info = await lstatOrNull(cursor);
      if (info === null) {
        if (missing === 'target' && isTarget) {
          await assertCurrent();
          return resolved;
        }
        fail('PROJECT_PATH_MISSING', '项目路径不存在');
      }
      if (info.isSymbolicLink()) {
        fail('PROJECT_PATH_UNSAFE', '项目路径不能包含符号链接或目录联接');
      }
      if (!isTarget && !info.isDirectory()) {
        fail('PROJECT_PATH_UNSAFE', '项目路径的父级不是普通目录');
      }
      if (isTarget && kind === 'file' && !info.isFile()) {
        fail('PROJECT_PATH_UNSAFE', '项目路径不是普通文件');
      }
      if (isTarget && kind === 'directory' && !info.isDirectory()) {
        fail('PROJECT_PATH_UNSAFE', '项目路径不是普通目录');
      }

      let canonical;
      let verified;
      try {
        canonical = await realpath(cursor);
        verified = await lstat(canonical, { bigint: true });
      } catch (error) {
        fail('PROJECT_PATH_CHANGED', '项目路径在检查期间发生变化', error);
      }
      if (!isInside(root.path, canonical, { allowRoot: true })
        || !samePath(cursor, canonical)
        || verified.isSymbolicLink()
        || !sameIdentity(info, verified)) {
        fail('PROJECT_PATH_CHANGED', '项目路径在检查期间发生变化');
      }
    }
    await assertCurrent();
    return resolved;
  };

  const existingFile = (target) => inspect(target, { kind: 'file', missing: 'reject' });
  const existingDirectory = (target) => inspect(target, { kind: 'directory', missing: 'reject' });
  const prepareFile = (target) => inspect(target, { kind: 'file', missing: 'target' });

  const ensureDirectory = async (target) => {
    await assertCurrent();
    const resolved = resolve(target);
    if (!isInside(root.path, resolved, { allowRoot: true })) {
      fail('PROJECT_PATH_UNSAFE', '项目目录越出当前项目');
    }
    if (samePath(root.path, resolved)) return root.path;
    let cursor = root.path;
    for (const segment of relative(root.path, resolved).split(sep).filter(Boolean)) {
      cursor = join(cursor, segment);
      const info = await lstatOrNull(cursor);
      if (info === null) {
        await assertCurrent();
        try {
          await mkdir(cursor);
        } catch (error) {
          if (error?.code !== 'EEXIST') {
            fail('PROJECT_PATH_UNAVAILABLE', '项目目录无法创建', error);
          }
        }
      }
      await inspect(cursor, { kind: 'directory', missing: 'reject' });
    }
    return resolved;
  };

  return Object.freeze({
    projectRoot: root.path,
    assertCurrent,
    existingFile,
    existingDirectory,
    prepareFile,
    ensureDirectory
  });
};
