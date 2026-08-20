import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { resolveProjectStorageOwnerRoot } from '../project-storage/layout.mjs';
import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { validateBuiltinGenerationRun } from './supervisor-state.mjs';

const STATE_FILENAME = 'builtin-generation-run.v1.json';

const rootPathFromResolution = (resolution, fail) => {
  const root = typeof resolution === 'string' ? resolution : resolution?.rootPath;
  if (typeof root !== 'string' || !root) {
    fail('PROJECT_ROOT_UNAVAILABLE', '项目根不可用', { status: 503 });
  }
  return root;
};

export const createProjectSerialExecutor = () => {
  const serial = new Map();
  return async (projectId, operation) => {
    const previous = serial.get(projectId) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(operation);
    serial.set(projectId, current);
    try {
      return await current;
    } finally {
      if (serial.get(projectId) === current) serial.delete(projectId);
    }
  };
};

export const createBuiltinGenerationSupervisorStore = ({ resolveProjectRoot, fail }) => {
  const storageFor = async (projectId, { create = false } = {}) => {
    const root = rootPathFromResolution(await resolveProjectRoot(projectId), fail);
    const ownerRoot = await resolveProjectStorageOwnerRoot(root, 'promptStudio', { create });
    return ownerRoot ? join(ownerRoot, STATE_FILENAME) : null;
  };

  const readRun = async (projectId) => {
    const path = await storageFor(projectId);
    if (!path) return null;
    let info;
    try {
      info = await lstat(path);
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
    if (!info.isFile() || info.isSymbolicLink() || info.size > 64 * 1024) {
      fail('SUPERVISOR_STATE_UNSAFE', '内置出图 supervisor 状态文件不安全');
    }
    try {
      return validateBuiltinGenerationRun(JSON.parse(await readFile(path, 'utf8')));
    } catch (error) {
      fail('SUPERVISOR_STATE_INVALID', '内置出图 supervisor 状态无法读取', { cause: error });
    }
  };

  const writeRun = async (projectId, run) => {
    const path = await storageFor(projectId, { create: true });
    await writeJsonFileAtomic(path, validateBuiltinGenerationRun(run));
    return run;
  };

  return Object.freeze({ readRun, writeRun });
};
