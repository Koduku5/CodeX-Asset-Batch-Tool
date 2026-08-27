import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm
} from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
  sep
} from 'node:path';

import {
  ManagedCodexWorkspaceError,
  failManagedWorkspace
} from './contracts.mjs';

export const defaultManagedWorkspaceFileSystem = Object.freeze({
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm
});

const PERMISSION_ERROR_CODES = new Set(['EACCES', 'EPERM', 'EROFS']);

const comparablePath = (value) => {
  const normalized = resolve(value).replace(/^\\\\\?\\/u, '').replaceAll('/', sep);
  return process.platform === 'win32' ? normalized.toLocaleLowerCase('en-US') : normalized;
};

export const sameManagedPath = (left, right) => comparablePath(left) === comparablePath(right);

export const isManagedPathInside = (root, candidate, { allowRoot = false } = {}) => {
  const offset = relative(resolve(root), resolve(candidate));
  if (!offset) return allowRoot;
  return offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset);
};

export const assertManagedPathInside = (root, candidate, label, options = undefined) => {
  if (!isManagedPathInside(root, candidate, options)) {
    failManagedWorkspace(
      'UNSAFE_MANAGED_WORKSPACE_PATH',
      `${label} 必须位于全局托管工作区内`
    );
  }
};

export const validateCanonicalApplicationStateRoot = (value) => {
  if (typeof value !== 'string' || !value || value.includes('\0') || !isAbsolute(value)) {
    failManagedWorkspace(
      'INVALID_MANAGED_WORKSPACE_ROOT',
      'applicationStateRoot 必须显式提供绝对路径'
    );
  }
  const segments = value.slice(parse(value).root.length).split(/[\\/]+/u);
  if (segments.some((segment) => segment === '.' || segment === '..' || !segment)) {
    failManagedWorkspace(
      'INVALID_MANAGED_WORKSPACE_ROOT',
      'applicationStateRoot 必须是规范化路径，不能含有空段、. 或 ..'
    );
  }
  const canonical = resolve(value);
  if (sameManagedPath(canonical, parse(canonical).root)) {
    failManagedWorkspace(
      'INVALID_MANAGED_WORKSPACE_ROOT',
      'applicationStateRoot 不能是文件系统根目录'
    );
  }
  return canonical;
};

const lstatOrNull = async (fileSystem, target) => {
  try {
    return await fileSystem.lstat(target, { bigint: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
};

const throwFsFailure = (error, label) => {
  if (error instanceof ManagedCodexWorkspaceError) throw error;
  const code = PERMISSION_ERROR_CODES.has(error?.code)
    ? 'MANAGED_WORKSPACE_UNWRITABLE'
    : 'MANAGED_WORKSPACE_IO_FAILED';
  failManagedWorkspace(code, `${label} 失败`, { cause: error });
};

const assertPlainEntry = async ({
  fileSystem,
  target,
  label,
  expectedKind,
  isReparsePoint
}) => {
  const info = await lstatOrNull(fileSystem, target);
  if (!info) return null;
  if (info.isSymbolicLink() || isReparsePoint(info, target)) {
    failManagedWorkspace(
      'UNSAFE_MANAGED_WORKSPACE_REPARSE_POINT',
      `${label} 含有符号链接、目录联接或 reparse point`
    );
  }
  if (expectedKind === 'directory' && !info.isDirectory()) {
    failManagedWorkspace('UNSAFE_MANAGED_WORKSPACE_PATH', `${label} 必须是普通目录`);
  }
  if (expectedKind === 'file' && !info.isFile()) {
    failManagedWorkspace('UNSAFE_MANAGED_WORKSPACE_PATH', `${label} 必须是普通文件`);
  }
  const canonical = await fileSystem.realpath(target);
  if (!sameManagedPath(canonical, target)) {
    const canonicalInfo = await lstatOrNull(fileSystem, canonical);
    const device = String(info.dev);
    const inode = String(info.ino);
    const hasStableIdentity = !(device === '0' && inode === '0');
    const canonicalHasStableIdentity = canonicalInfo
      && !(String(canonicalInfo.dev) === '0' && String(canonicalInfo.ino) === '0');
    if (!hasStableIdentity || !canonicalHasStableIdentity) {
      failManagedWorkspace(
        'MANAGED_FILE_IDENTITY_UNAVAILABLE',
        `${label} 的规范路径不同且无法取得稳定文件身份`
      );
    }
    const sameEntry = canonicalInfo
      && String(canonicalInfo.dev) === device
      && String(canonicalInfo.ino) === inode
      && canonicalInfo.isDirectory() === info.isDirectory()
      && canonicalInfo.isFile() === info.isFile();
    if (!sameEntry) {
      failManagedWorkspace(
        'UNSAFE_MANAGED_WORKSPACE_REPARSE_POINT',
        `${label} 的真实路径与声明路径不一致`
      );
    }
  }
  return info;
};

const existingPathSegments = (target) => {
  const absolute = resolve(target);
  const root = parse(absolute).root;
  const offset = relative(root, absolute);
  const segments = offset ? offset.split(sep) : [];
  const paths = [root];
  let cursor = root;
  for (const segment of segments) {
    cursor = join(cursor, segment);
    paths.push(cursor);
  }
  return paths;
};

const stableEntryIdentity = (target, info) => {
  const device = String(info.dev);
  const inode = String(info.ino);
  if (device === '0' && inode === '0') {
    failManagedWorkspace(
      'MANAGED_FILE_IDENTITY_UNAVAILABLE',
      `无法取得 ${target} 的稳定文件身份，拒绝执行破坏性操作`
    );
  }
  return Object.freeze({
    path: resolve(target),
    device,
    inode,
    kind: info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other'
  });
};

const sameStableEntryIdentity = (left, right) => left.device === right.device
  && left.inode === right.inode
  && left.kind === right.kind;

export const createManagedPathSafety = ({
  fileSystem = defaultManagedWorkspaceFileSystem,
  isReparsePoint = () => false
} = {}) => {
  if (!fileSystem || typeof fileSystem !== 'object'
    || !['lstat', 'mkdir', 'realpath', 'readdir', 'rename', 'rm'].every(
      (key) => typeof fileSystem[key] === 'function'
    )
    || typeof isReparsePoint !== 'function') {
    throw new TypeError('managed workspace path-safety dependencies are invalid');
  }

  const assertExistingPlainDirectory = async (target, label) => {
    try {
      const info = await assertPlainEntry({
        fileSystem,
        target,
        label,
        expectedKind: 'directory',
        isReparsePoint
      });
      if (!info) failManagedWorkspace('MANAGED_WORKSPACE_MISSING', `${label} 不存在`);
      return info;
    } catch (error) {
      throwFsFailure(error, `检查${label}`);
    }
  };

  const assertExistingPlainFile = async (target, label) => {
    try {
      const info = await assertPlainEntry({
        fileSystem,
        target,
        label,
        expectedKind: 'file',
        isReparsePoint
      });
      if (!info) failManagedWorkspace('MANAGED_WORKSPACE_MISSING', `${label} 不存在`);
      return info;
    } catch (error) {
      throwFsFailure(error, `检查${label}`);
    }
  };

  const assertExistingSafeChain = async (target, label, { finalKind = 'directory' } = {}) => {
    const paths = existingPathSegments(target);
    try {
      for (let index = 0; index < paths.length; index += 1) {
        const current = paths[index];
        const expectedKind = index === paths.length - 1 ? finalKind : 'directory';
        const info = await assertPlainEntry({
          fileSystem,
          target: current,
          label,
          expectedKind,
          isReparsePoint
        });
        if (!info) failManagedWorkspace('MANAGED_WORKSPACE_MISSING', `${label} 不存在`);
      }
    } catch (error) {
      throwFsFailure(error, `检查${label}`);
    }
  };

  const ensureSafeDirectory = async (target, label) => {
    const paths = existingPathSegments(target);
    try {
      for (const current of paths) {
        let info = await assertPlainEntry({
          fileSystem,
          target: current,
          label,
          expectedKind: 'directory',
          isReparsePoint
        });
        if (!info) {
          try {
            await fileSystem.mkdir(current, { recursive: false, mode: 0o700 });
          } catch (error) {
            if (error?.code !== 'EEXIST') throw error;
          }
          info = await assertPlainEntry({
            fileSystem,
            target: current,
            label,
            expectedKind: 'directory',
            isReparsePoint
          });
          if (!info) failManagedWorkspace('MANAGED_WORKSPACE_IO_FAILED', `${label} 创建后不存在`);
        }
      }
      return resolve(target);
    } catch (error) {
      throwFsFailure(error, `创建${label}`);
    }
  };

  const captureStableSafeChain = async (target, label, { finalKind = 'directory' } = {}) => {
    const paths = existingPathSegments(target);
    const identities = [];
    try {
      for (let index = 0; index < paths.length; index += 1) {
        const current = paths[index];
        const expectedKind = index === paths.length - 1 ? finalKind : 'directory';
        const info = await assertPlainEntry({
          fileSystem,
          target: current,
          label,
          expectedKind,
          isReparsePoint
        });
        if (!info) failManagedWorkspace('MANAGED_WORKSPACE_MISSING', `${label} 不存在`);
        identities.push(stableEntryIdentity(current, info));
      }
      return Object.freeze(identities);
    } catch (error) {
      throwFsFailure(error, `绑定${label}路径身份`);
    }
  };

  const assertStableSafeChain = async (identities, label) => {
    if (!Array.isArray(identities) || identities.length === 0) {
      throw new TypeError('stable managed path identity chain is invalid');
    }
    try {
      for (const expected of identities) {
        const info = await assertPlainEntry({
          fileSystem,
          target: expected.path,
          label,
          expectedKind: expected.kind,
          isReparsePoint
        });
        if (!info) {
          failManagedWorkspace('MANAGED_PATH_IDENTITY_CHANGED', `${label} 在操作期间消失`);
        }
        const actual = stableEntryIdentity(expected.path, info);
        if (!sameStableEntryIdentity(expected, actual)) {
          failManagedWorkspace('MANAGED_PATH_IDENTITY_CHANGED', `${label} 在操作期间被替换`);
        }
      }
      return true;
    } catch (error) {
      throwFsFailure(error, `复核${label}路径身份`);
    }
  };

  const inspectBoundedTree = async (target, {
    maxEntries = 1_024,
    maxBytes = 512 * 1024 * 1024,
    maxDepth = 16
  } = {}) => {
    if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0
      || !Number.isSafeInteger(maxBytes) || maxBytes <= 0
      || !Number.isSafeInteger(maxDepth) || maxDepth <= 0) {
      throw new TypeError('managed workspace cleanup limits are invalid');
    }
    let entries = 0;
    let bytes = 0;
    const visit = async (current, depth) => {
      if (depth > maxDepth) {
        failManagedWorkspace('MANAGED_CLEANUP_LIMIT_EXCEEDED', '暂存目录层级超过自动清理上限');
      }
      const info = await assertPlainEntry({
        fileSystem,
        target: current,
        label: '待清理暂存内容',
        expectedKind: null,
        isReparsePoint
      });
      if (!info) return;
      entries += 1;
      if (entries > maxEntries) {
        failManagedWorkspace('MANAGED_CLEANUP_LIMIT_EXCEEDED', '暂存条目数超过自动清理上限');
      }
      if (info.isFile()) {
        bytes += Number(info.size);
        if (!Number.isSafeInteger(bytes) || bytes > maxBytes) {
          failManagedWorkspace('MANAGED_CLEANUP_LIMIT_EXCEEDED', '暂存文件总大小超过自动清理上限');
        }
        return;
      }
      if (!info.isDirectory()) {
        failManagedWorkspace('UNSAFE_MANAGED_WORKSPACE_PATH', '待清理暂存内容不是普通文件或目录');
      }
      const children = await fileSystem.readdir(current);
      children.sort((left, right) => left.localeCompare(right));
      for (const child of children) await visit(join(current, child), depth + 1);
    };
    try {
      await visit(target, 0);
      return { entries, bytes };
    } catch (error) {
      throwFsFailure(error, '检查待清理暂存目录');
    }
  };

  const removeExactBoundedTree = async (root, target, {
    limits = undefined,
    quarantinePath,
    validateIdentity
  } = {}) => {
    assertManagedPathInside(root, target, '待清理暂存目录');
    if (typeof quarantinePath !== 'string'
      || !sameManagedPath(dirname(resolve(quarantinePath)), root)
      || !/^\.ka-cleanup-v1-[a-f0-9]{64}$/u.test(basename(quarantinePath))
      || typeof validateIdentity !== 'function') {
      throw new TypeError('managed cleanup quarantine contract is invalid');
    }
    const [targetInfo, quarantineInfo] = await Promise.all([
      lstatOrNull(fileSystem, target),
      lstatOrNull(fileSystem, quarantinePath)
    ]);
    if (targetInfo && quarantineInfo) {
      failManagedWorkspace('MANAGED_CLEANUP_QUARANTINE_CONFLICT', '清理隔离目标已存在');
    }
    const deleteVerifiedQuarantine = async (expectedTargetIdentity = null) => {
      const quarantineChain = await captureStableSafeChain(
        quarantinePath,
        '清理隔离暂存目录'
      );
      if (expectedTargetIdentity
        && !sameStableEntryIdentity(expectedTargetIdentity, quarantineChain.at(-1))) {
        failManagedWorkspace(
          'MANAGED_PATH_IDENTITY_CHANGED',
          '移入清理隔离区的目录不是已核验的 claim 暂存目录'
        );
      }
      await validateIdentity(quarantinePath);
      await inspectBoundedTree(quarantinePath, limits);
      await assertStableSafeChain(quarantineChain, '清理隔离暂存目录');
      await validateIdentity(quarantinePath);
      await assertStableSafeChain(quarantineChain, '清理隔离暂存目录');
      if (await lstatOrNull(fileSystem, target)) {
        failManagedWorkspace(
          'MANAGED_CLEANUP_QUARANTINE_CONFLICT',
          '原 claim 暂存目录在隔离清理期间被重新创建'
        );
      }
      await fileSystem.rm(quarantinePath, { recursive: true, force: false, maxRetries: 0 });
      return true;
    };
    if (!targetInfo) {
      if (!quarantineInfo) return false;
      try {
        return await deleteVerifiedQuarantine();
      } catch (error) {
        throwFsFailure(error, '恢复删除清理隔离暂存目录');
      }
    }
    const originalChain = await captureStableSafeChain(target, '待清理暂存目录');
    const originalTargetIdentity = originalChain.at(-1);
    await validateIdentity(target);
    await inspectBoundedTree(target, limits);
    await assertStableSafeChain(originalChain, '待清理暂存目录');
    await validateIdentity(target);
    await assertStableSafeChain(originalChain, '待清理暂存目录');
    let moved = false;
    try {
      await fileSystem.rename(target, quarantinePath);
      moved = true;
      return await deleteVerifiedQuarantine(originalTargetIdentity);
    } catch (error) {
      throwFsFailure(
        error,
        moved ? '删除清理隔离暂存目录' : '把过期暂存目录移入清理隔离区'
      );
    }
  };

  return Object.freeze({
    assertExistingPlainDirectory,
    assertExistingPlainFile,
    assertExistingSafeChain,
    assertStableSafeChain,
    captureStableSafeChain,
    ensureSafeDirectory,
    inspectBoundedTree,
    removeExactBoundedTree
  });
};

export const managedPathBasename = (value) => basename(resolve(value));
