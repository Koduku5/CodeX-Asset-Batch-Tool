import { basename, dirname } from 'node:path';

import { screenplayStoragePaths } from '../../../engine/scripts/lib/project-storage-layout.mjs';
import { resolveProjectScreenplayRoot } from '../project-storage/layout.mjs';
import { forceCancelPreparedGeneration, resumePreparedGeneration } from './pool-control.mjs';

export function createImagegenRecoveryOperations({
  resolveProjectRoot,
  validateProjectRoot,
  inspectDirectory,
  inspectDirectFile,
  parseJsonFile,
  validateQueue,
  validateProgress,
  validateLock,
  maxLockBytes,
  HandoffError,
  fail,
  releaseBuiltinExecution
}) {
  const context = async (projectId) => {
    const project = await validateProjectRoot(projectId, resolveProjectRoot);
    const cacheTarget = await resolveProjectScreenplayRoot(project.path);
    const cache = await inspectDirectory(dirname(cacheTarget), basename(cacheTarget));
    return { project, cache, storage: screenplayStoragePaths(cache.path) };
  };
  const releaseExecution = (projectId, cache, storage) => (execution) => releaseBuiltinExecution({
    projectId, cacheDir: cache.path, storage, execution
  });
  const recoveryInput = ({ projectId, project, cache, storage, ...options }) => ({
    projectId,
    projectRoot: project.path,
    cache,
    storage,
    inspectDirectFile,
    parseJsonFile,
    validateQueue,
    validateProgress,
    validateLock,
    maxLockBytes,
    HandoffError,
    fail,
    recoveryOnly: true,
    releaseExecution: releaseExecution(projectId, cache, storage),
    ...options
  });

  const recoverCurrent = async ({
    projectId,
    expireTransient = false,
    preserveRetryable = false
  } = {}) => {
    const resolved = await context(projectId);
    const recovered = await forceCancelPreparedGeneration(recoveryInput({
      projectId,
      ...resolved,
      expireTransient: expireTransient === true,
      preserveRetryable: preserveRetryable === true
    }));
    if (!recovered) fail('IMAGEGEN_RECOVERY_NOT_REQUIRED', '当前没有需要恢复的内置出图项');
    return recovered;
  };

  const abandonRecovery = async ({ projectId } = {}) => {
    const resolved = await context(projectId);
    const recovered = await forceCancelPreparedGeneration(recoveryInput({
      projectId, ...resolved, expireTransient: true, abandonBlocked: true
    }));
    if (!recovered) fail('IMAGEGEN_RECOVERY_NOT_REQUIRED', '当前没有可放弃的未落库出图项');
    return recovered;
  };

  const resumeCurrent = async ({ projectId } = {}) => {
    const { cache, storage } = await context(projectId);
    const resumed = await resumePreparedGeneration({
      projectId,
      cache,
      storage,
      inspectDirectFile,
      parseJsonFile,
      validateQueue,
      validateProgress,
      validateLock,
      maxLockBytes,
      HandoffError,
      fail,
      releaseExecution: releaseExecution(projectId, cache, storage)
    });
    if (!resumed) fail('IMAGEGEN_NOT_PAUSED', '当前没有可继续的人工暂停队列');
    return resumed;
  };

  return Object.freeze({ recoverCurrent, abandonRecovery, resumeCurrent });
}
