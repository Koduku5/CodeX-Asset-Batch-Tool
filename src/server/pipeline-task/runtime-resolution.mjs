import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';

import {
  PipelineTaskRunnerError,
  escapesRoot
} from './contracts.mjs';
import {
  createProjectPathAuthority,
  ProjectPathAuthorityError
} from '../project-storage/path-authority.mjs';
import {
  canonicalSoftwareScriptsRoot as canonicalSoftwareScriptsRootDefault,
  resolveSoftwareScriptFile
} from '../software-runtime-layout.mjs';


const rootPathFromResolution = (value) => {
  const candidate = typeof value === 'string'
    ? value
    : value && typeof value === 'object'
      ? value.rootPath
      : null;
  if (typeof candidate !== 'string' || !isAbsolute(candidate)) {
    throw new PipelineTaskRunnerError('PROJECT_ROOT_UNAVAILABLE', '无法解析项目运行目录', { status: 503 });
  }
  return resolve(candidate);
};

const canonicalProjectRoot = async (candidate) => {
  try {
    return (await createProjectPathAuthority(candidate)).projectRoot;
  } catch (error) {
    if (!(error instanceof ProjectPathAuthorityError)) throw error;
    const unsafe = error.code === 'PROJECT_ROOT_UNSAFE' || error.code === 'PROJECT_ROOT_CHANGED';
    throw new PipelineTaskRunnerError(
      unsafe ? 'PROJECT_ROOT_UNSAFE' : 'PROJECT_ROOT_UNAVAILABLE',
      unsafe ? '项目运行目录不安全' : '项目运行目录不可用',
      { status: unsafe ? 409 : 503 }
    );
  }
};

const canonicalSoftwareScriptsRoot = async (candidate, projectRoot) => {
  try {
    return await canonicalSoftwareScriptsRootDefault(candidate, { projectRoot });
  } catch (error) {
    throw new PipelineTaskRunnerError(
      error?.code === 'SOFTWARE_SCRIPTS_UNSAFE'
        ? 'SOFTWARE_SCRIPTS_UNSAFE'
        : 'SOFTWARE_SCRIPTS_UNAVAILABLE',
      error?.code === 'SOFTWARE_SCRIPTS_UNSAFE'
        ? '软件级 scripts 根不能与项目根重叠'
        : '软件级 scripts 根不可用',
      { status: error?.code === 'SOFTWARE_SCRIPTS_UNSAFE' ? 409 : 503 }
    );
  }
};

const resolveRuntimeFile = async (projectRoot, segments, softwareScriptsRoot = null) => {
  if (segments?.[0] === 'scripts') {
    if (typeof softwareScriptsRoot !== 'string') {
      throw new PipelineTaskRunnerError('SOFTWARE_SCRIPTS_UNAVAILABLE', '软件级 scripts 根不可用', { status: 503 });
    }
    try {
      return await resolveSoftwareScriptFile(softwareScriptsRoot, segments.slice(1));
    } catch (error) {
      throw new PipelineTaskRunnerError(
        /UNSAFE/u.test(error?.code ?? '')
          ? 'RUNTIME_FILE_UNSAFE'
          : 'RUNTIME_FILE_MISSING',
        /UNSAFE/u.test(error?.code ?? '')
          ? '软件运行文件不安全'
          : '软件运行文件缺失',
        { status: /UNSAFE/u.test(error?.code ?? '') ? 409 : 503 }
      );
    }
  }
  const target = resolve(projectRoot, ...segments);
  if (escapesRoot(relative(projectRoot, target))) {
    throw new PipelineTaskRunnerError('RUNTIME_FILE_UNSAFE', '项目运行文件不安全', { status: 409 });
  }
  let cursor = projectRoot;
  try {
    for (const segment of segments) {
      cursor = resolve(cursor, segment);
      const info = await lstat(cursor);
      if (info.isSymbolicLink()) {
        throw new PipelineTaskRunnerError('RUNTIME_FILE_UNSAFE', '项目运行文件不安全', { status: 409 });
      }
    }
    const targetInfo = await lstat(target);
    if (!targetInfo.isFile()) throw new Error('Runtime target is not a file');
    const canonicalTarget = await realpath(target);
    if (escapesRoot(relative(projectRoot, canonicalTarget))) {
      throw new PipelineTaskRunnerError('RUNTIME_FILE_UNSAFE', '项目运行文件不安全', { status: 409 });
    }
    return canonicalTarget;
  } catch (error) {
    if (error instanceof PipelineTaskRunnerError) throw error;
    throw new PipelineTaskRunnerError(
      'RUNTIME_FILE_MISSING',
      `项目运行文件缺失：${segments.join('/')}`,
      { status: 503 }
    );
  }
};


export {
  canonicalSoftwareScriptsRoot,
  canonicalProjectRoot,
  resolveRuntimeFile,
  rootPathFromResolution
};
