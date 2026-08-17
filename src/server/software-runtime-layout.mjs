import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROJECT_PROMPT_CATALOG_ENV = 'KA_PROJECT_PROMPT_CATALOG';
export const DEFAULT_SOFTWARE_SCRIPTS_ROOT = resolve(
  fileURLToPath(new URL('../../engine/scripts/', import.meta.url))
);

export class SoftwareRuntimeLayoutError extends Error {
  constructor(code, message, cause = null) {
    super(message, cause ? { cause } : undefined);
    this.name = 'SoftwareRuntimeLayoutError';
    this.code = code;
  }
}

const fail = (code, message, cause = null) => {
  throw new SoftwareRuntimeLayoutError(code, message, cause);
};

const outside = (root, candidate) => {
  const offset = relative(root, candidate);
  return offset === '..' || offset.startsWith(`..${sep}`) || isAbsolute(offset);
};

const canonicalOrdinaryDirectory = async (candidate, label) => {
  if (typeof candidate !== 'string' || !isAbsolute(candidate)) {
    fail('SOFTWARE_SCRIPTS_INVALID', `${label}必须是绝对路径`);
  }
  const requested = resolve(candidate);
  try {
    const info = await lstat(requested);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      fail('SOFTWARE_SCRIPTS_UNSAFE', `${label}不是普通目录`);
    }
    return await realpath(requested);
  } catch (error) {
    if (error instanceof SoftwareRuntimeLayoutError) throw error;
    fail('SOFTWARE_SCRIPTS_UNAVAILABLE', `${label}不可用`, error);
  }
};

export const canonicalSoftwareScriptsRoot = async (candidate, { projectRoot = null } = {}) => {
  const scriptsRoot = await canonicalOrdinaryDirectory(candidate, '软件级 scripts 根');
  if (projectRoot !== null) {
    const canonicalProjectRoot = await canonicalOrdinaryDirectory(projectRoot, '项目根');
    if (!outside(canonicalProjectRoot, scriptsRoot) || !outside(scriptsRoot, canonicalProjectRoot)) {
      fail('SOFTWARE_SCRIPTS_UNSAFE', '软件级 scripts 根不能与项目根重叠');
    }
  }
  return scriptsRoot;
};

export const resolveSoftwareScriptFile = async (scriptsRootInput, segments) => {
  if (!Array.isArray(segments) || segments.length === 0
    || segments.some((segment) => typeof segment !== 'string' || !segment
      || segment === '.' || segment === '..' || /[/\\]/u.test(segment))) {
    fail('SOFTWARE_SCRIPT_PATH_INVALID', '软件脚本路径片段无效');
  }
  const scriptsRoot = await canonicalSoftwareScriptsRoot(scriptsRootInput);
  const target = resolve(scriptsRoot, ...segments);
  if (outside(scriptsRoot, target)) {
    fail('SOFTWARE_SCRIPT_PATH_UNSAFE', '软件脚本路径越出软件级 scripts 根');
  }
  let cursor = scriptsRoot;
  try {
    for (const segment of segments) {
      cursor = resolve(cursor, segment);
      const info = await lstat(cursor);
      if (info.isSymbolicLink()) {
        fail('SOFTWARE_SCRIPT_PATH_UNSAFE', '软件脚本路径中含有符号链接或目录联接');
      }
    }
    const info = await lstat(target);
    if (!info.isFile()) fail('SOFTWARE_SCRIPT_PATH_INVALID', '软件脚本不是普通文件');
    const canonicalTarget = await realpath(target);
    if (outside(scriptsRoot, canonicalTarget)) {
      fail('SOFTWARE_SCRIPT_PATH_UNSAFE', '软件脚本路径越出软件级 scripts 根');
    }
    return canonicalTarget;
  } catch (error) {
    if (error instanceof SoftwareRuntimeLayoutError) throw error;
    fail('SOFTWARE_SCRIPT_UNAVAILABLE', '软件脚本不可用', error);
  }
};
