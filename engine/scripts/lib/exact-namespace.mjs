import { spawn } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { dirname } from 'node:path';

import {
  moveWithWindowsFileApi,
  unlinkWithWindowsFileApi
} from './exact-namespace-windows.mjs';
import {
  createPrivateNamespaceEntryWithWindowsFileApi
} from './exact-private-namespace-windows.mjs';
import {
  replacePrivateFileContentsWithWindowsFileApi
} from './exact-private-file-windows.mjs';

const wait = (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs));
const WINDOWS_RETRY_DELAYS_MS = Object.freeze([15, 30, 60]);
const WINDOWS_RETRYABLE_CODES = new Set(['EACCES', 'EBUSY', 'EPERM']);

const identityMilliseconds = (info, name) => {
  const nanoseconds = info[`${name.slice(0, -2)}Ns`];
  return typeof nanoseconds === 'bigint' ? Number(nanoseconds) / 1_000_000 : Number(info[name]);
};

export const captureFileIdentity = (info) => Object.freeze({
  dev: Number(info.dev),
  ...(typeof info.dev === 'bigint' ? { devExact: info.dev.toString() } : {}),
  ino: Number(info.ino),
  ...(typeof info.ino === 'bigint' ? { inoExact: info.ino.toString() } : {}),
  size: Number(info.size),
  ...(typeof info.size === 'bigint' ? { sizeExact: info.size.toString() } : {}),
  birthtimeMs: identityMilliseconds(info, 'birthtimeMs'),
  ctimeMs: identityMilliseconds(info, 'ctimeMs'),
  mtimeMs: identityMilliseconds(info, 'mtimeMs')
});

const sameFileId = (left, right) => left?.dev === right?.dev
  && (left?.inoExact !== undefined && right?.inoExact !== undefined
    ? left.inoExact === right.inoExact
    : left?.ino === right?.ino);

export const sameCapturedFileIdentity = (left, right) => sameFileId(left, right)
  && left?.size === right?.size
  && left?.birthtimeMs === right?.birthtimeMs
  && left?.ctimeMs === right?.ctimeMs
  && left?.mtimeMs === right?.mtimeMs;

export const capturedIdentitySurvivesHardLink = (prepared, linked) => (
  sameFileId(prepared, linked)
  && prepared?.size === linked?.size
  && prepared?.birthtimeMs === linked?.birthtimeMs
  && prepared?.mtimeMs === linked?.mtimeMs
);

export const capturedIdentitySurvivesPublicationRename = (
  prepared,
  moved,
  platform = process.platform
) => sameFileId(prepared, moved)
  && prepared?.size === moved?.size
  && prepared?.mtimeMs === moved?.mtimeMs
  && (platform === 'win32' || prepared?.birthtimeMs === moved?.birthtimeMs);

const POSIX_EXCLUSIVE_MOVE_PROGRAM = String.raw`
import ctypes
import errno
import os
import sys

source = os.environ['KA_EXACT_NAMESPACE_SOURCE']
target = os.environ['KA_EXACT_NAMESPACE_TARGET']
libc = ctypes.CDLL(None, use_errno=True)

if sys.platform.startswith('linux'):
    rename_no_replace = getattr(libc, 'renameat2', None)
    if rename_no_replace is None:
        sys.exit(21)
    rename_no_replace.argtypes = [
        ctypes.c_int,
        ctypes.c_char_p,
        ctypes.c_int,
        ctypes.c_char_p,
        ctypes.c_uint,
    ]
    rename_no_replace.restype = ctypes.c_int
    result = rename_no_replace(
        -100,
        os.fsencode(source),
        -100,
        os.fsencode(target),
        1,
    )
elif sys.platform == 'darwin':
    rename_no_replace = getattr(libc, 'renamex_np', None)
    if rename_no_replace is None:
        sys.exit(21)
    rename_no_replace.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
    rename_no_replace.restype = ctypes.c_int
    result = rename_no_replace(os.fsencode(source), os.fsencode(target), 4)
else:
    sys.exit(21)

if result == 0:
    sys.exit(0)

failure = ctypes.get_errno()
if failure == errno.EEXIST:
    sys.exit(17)
if failure == errno.ENOENT:
    sys.exit(19)
if failure in (errno.ENOSYS, errno.ENOTSUP, errno.EINVAL):
    sys.exit(21)
if failure == errno.EXDEV:
    sys.exit(18)
if failure == errno.EACCES:
    sys.exit(13)
if failure == errno.EPERM:
    sys.exit(1)
sys.exit(20)
`;

const codedMoveError = (message, code, cause = undefined) => {
  const error = new Error(message, cause === undefined ? undefined : { cause });
  error.code = code;
  return error;
};

const privateEntryName = (entryName) => {
  if (typeof entryName !== 'string' || entryName.length === 0
    || entryName === '.' || entryName === '..'
    || entryName.includes('/') || entryName.includes('\\')) {
    throw new TypeError('private namespace entry name must be one path segment');
  }
  return entryName;
};

export const createPrivateNamespaceEntryNoReplace = async (
  parentPath,
  entryName,
  {
    root = '',
    directory = false,
    expectedParentIdentity = null,
    platform = process.platform,
    createWindows = createPrivateNamespaceEntryWithWindowsFileApi,
  } = {},
) => {
  privateEntryName(entryName);
  if (platform !== 'win32') {
    throw codedMoveError('当前平台不支持父目录绑定的私有命名空间创建', 'ENOTSUP');
  }
  return createWindows({
    root,
    parentPath,
    entryName,
    directory,
    expectedParentIdentity,
  });
};

export const createPrivateDirectoryNoReplace = (parentPath, entryName, options = {}) => (
  createPrivateNamespaceEntryNoReplace(parentPath, entryName, {
    ...options,
    directory: true,
  })
);

export const reservePrivateFileNoReplace = (parentPath, entryName, options = {}) => (
  createPrivateNamespaceEntryNoReplace(parentPath, entryName, {
    ...options,
    directory: false,
  })
);

export const replacePrivateFileContentsExact = async ({
  root,
  parentPath,
  entryName,
  expectedParentIdentity,
  expectedIdentity,
  sourcePath,
  expectedSourceIdentity,
}, {
  platform = process.platform,
  replaceWindows = replacePrivateFileContentsWithWindowsFileApi,
  waitForRetry = wait,
  retryDelays = WINDOWS_RETRY_DELAYS_MS,
} = {}) => {
  if (platform !== 'win32') {
    throw codedMoveError('当前平台不支持父目录绑定的精确私有文件写入', 'ENOTSUP');
  }
  const operation = {
    root,
    parentPath,
    entryName: privateEntryName(entryName),
    expectedParentIdentity,
    expectedIdentity,
    sourcePath,
    expectedSourceIdentity,
  };
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await replaceWindows(operation);
    } catch (error) {
      if (!WINDOWS_RETRYABLE_CODES.has(error?.code) || attempt >= retryDelays.length) throw error;
      await waitForRetry(retryDelays[attempt]);
    }
  }
};

const pythonExecutable = () => String(process.env.KA_PYTHON_RUNTIME ?? '').trim() || 'python3';

const moveWithPosixFileApi = async (source, target, expectedIdentity, platform) => {
  if (!['linux', 'darwin'].includes(platform)) {
    throw codedMoveError('POSIX 无覆盖文件移动在当前平台不可用', 'ENOTSUP');
  }
  if (expectedIdentity !== null && expectedIdentity !== undefined) {
    // POSIX has no portable pathname move that is conditional on a captured
    // inode. A preflight would reopen the source-replacement race, so the
    // default adapter fails closed; an exact platform adapter may be injected.
    throw codedMoveError('POSIX 无覆盖移动无法绑定精确源文件身份', 'ENOTSUP');
  }
  let exitCode;
  try {
    exitCode = await new Promise((resolve, reject) => {
      const child = spawn(pythonExecutable(), ['-I', '-c', POSIX_EXCLUSIVE_MOVE_PROGRAM], {
        windowsHide: true,
        stdio: 'ignore',
        env: {
          ...process.env,
          KA_EXACT_NAMESPACE_SOURCE: source,
          KA_EXACT_NAMESPACE_TARGET: target
        }
      });
      child.once('error', reject);
      child.once('close', resolve);
    });
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw codedMoveError('POSIX 无覆盖文件移动运行时不可用', 'ENOTSUP', error);
    }
    throw error;
  }
  if (exitCode === 0) return;
  const code = new Map([
    [1, 'EPERM'],
    [13, 'EACCES'],
    [17, 'EEXIST'],
    [18, 'EXDEV'],
    [19, 'ENOENT'],
    [21, 'ENOTSUP']
  ]).get(exitCode) ?? 'EIO';
  throw codedMoveError('POSIX 无覆盖文件移动失败', code);
};

const unlinkWithPosixFileApi = async () => {
  // POSIX exposes unlink-by-name, not conditional unlink-by-file-id. Refuse to
  // mutate a path whose exact source ownership cannot be bound atomically.
  throw codedMoveError('POSIX 不支持按精确文件身份删除', 'ENOTSUP');
};

export const moveFileNoReplace = async (
  source,
  target,
  {
    platform = process.platform,
    moveWindows = moveWithWindowsFileApi,
    movePosix = moveWithPosixFileApi,
    waitForRetry = wait,
    retryDelays = WINDOWS_RETRY_DELAYS_MS,
    expectedIdentity = null,
    expectedTargetParentIdentity = null,
    root = '',
    directory = false
  } = {}
) => {
  if (platform === 'win32') {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await moveWindows(
          source,
          target,
          expectedIdentity,
          root,
          directory,
          expectedTargetParentIdentity,
        );
        return;
      } catch (error) {
        if (!WINDOWS_RETRYABLE_CODES.has(error?.code) || attempt >= retryDelays.length) {
          throw error;
        }
        await waitForRetry(retryDelays[attempt]);
      }
    }
  }
  if (!['linux', 'darwin'].includes(platform)) {
    throw codedMoveError('无覆盖文件移动在当前平台不可用', 'ENOTSUP');
  }
  await movePosix(source, target, expectedIdentity, platform);
};

export const moveDirectoryNoReplace = (source, target, options = {}) => moveFileNoReplace(
  source,
  target,
  { ...options, directory: true }
);

export const unlinkFileExact = async (
  source,
  {
    platform = process.platform,
    unlinkWindows = unlinkWithWindowsFileApi,
    unlinkPosix = unlinkWithPosixFileApi,
    waitForRetry = wait,
    retryDelays = WINDOWS_RETRY_DELAYS_MS,
    expectedIdentity = null,
    root = '',
    directory = false
  } = {}
) => {
  if (platform === 'win32') {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await unlinkWindows(source, expectedIdentity, root, directory);
        return;
      } catch (error) {
        if (!WINDOWS_RETRYABLE_CODES.has(error?.code) || attempt >= retryDelays.length) {
          throw error;
        }
        await waitForRetry(retryDelays[attempt]);
      }
    }
  }
  if (!['linux', 'darwin'].includes(platform)) {
    throw codedMoveError('精确文件删除在当前平台不可用', 'ENOTSUP');
  }
  await unlinkPosix(source, expectedIdentity, platform);
};

export const removeDirectoryExact = (source, options = {}) => unlinkFileExact(source, {
  ...options,
  directory: true
});

/**
 * Retire one namespace entry only when its final lookup still names the exact
 * file object captured by its owner. Callers keep path policy and error terms.
 */
export const cleanupExactNamespaceEntry = async ({
  root,
  targetPath,
  expectedIdentity,
  assertSafePath,
  fileIdentity,
  sameFileIdentity,
  syncDirectory,
  conflict,
  missingMessage,
  changedBeforeMessage,
  changedDuringMessage,
  maybeFault = async () => {},
  beforeIdentityFaultStage = 'before_exact_namespace_cleanup_identity',
  afterIdentityFaultStage = 'after_exact_namespace_cleanup_identity',
  faultPayload = ({ targetPath: target, expectedIdentity: expected }) => ({
    targetPath: target,
    expectedIdentity: expected
  }),
  missingAllowed = false,
  platform = process.platform,
  unlinkExact = unlinkFileExact,
  lstatFile = (target) => lstat(target, { bigint: true })
} = {}) => {
  for (const dependency of [
    assertSafePath,
    fileIdentity,
    sameFileIdentity,
    syncDirectory,
    conflict,
    maybeFault,
    faultPayload,
    unlinkExact,
    lstatFile
  ]) {
    if (typeof dependency !== 'function') {
      throw new TypeError('exact namespace cleanup dependencies must be functions');
    }
  }
  const missing = () => conflict(missingMessage);
  try {
    await assertSafePath(root, targetPath, { targetMayBeMissing: false });
  } catch (error) {
    if (error?.code === 'ENOENT' && missingAllowed) return false;
    if (error?.code === 'ENOENT') throw missing();
    throw error;
  }
  await maybeFault(beforeIdentityFaultStage, Object.freeze(faultPayload({
    targetPath,
    expectedIdentity
  })));
  let info;
  try {
    await assertSafePath(root, targetPath, { targetMayBeMissing: false });
    info = await lstatFile(targetPath);
  } catch (error) {
    if (error?.code === 'ENOENT' && missingAllowed) return false;
    if (error?.code === 'ENOENT') throw missing();
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink()
    || !sameFileIdentity(fileIdentity(info), expectedIdentity)) {
    throw conflict(changedBeforeMessage);
  }
  await maybeFault(afterIdentityFaultStage, Object.freeze(faultPayload({
    targetPath,
    expectedIdentity
  })));
  try {
    await unlinkExact(targetPath, { expectedIdentity, platform, root });
  } catch (error) {
    if (error?.code === 'ESOURCECHANGED') {
      const changed = conflict(changedDuringMessage);
      changed.cause = error;
      throw changed;
    }
    throw error;
  }
  await syncDirectory(dirname(targetPath));
  return true;
};
