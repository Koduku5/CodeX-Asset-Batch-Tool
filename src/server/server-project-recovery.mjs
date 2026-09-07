import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { recoverPendingTransaction } from '../../engine/scripts/lib/pipeline-runtime/transaction-protocol.mjs';
import { resolveProjectScreenplayRoot } from './project-storage/layout.mjs';
import { ProjectRootIndexError } from './project-root-index.mjs';

export const resolveExistingCacheDirectory = async (projectRoot, declaredCacheDir, offset) => {
  let cursor = projectRoot;
  for (const segment of offset.split(sep)) {
    cursor = resolve(cursor, segment);
    let info;
    try {
      info = await lstat(cursor);
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error('project cache path contains an unsafe component');
    }
    const canonical = await realpath(cursor);
    const samePath = process.platform === 'win32'
      ? canonical.toLowerCase() === cursor.toLowerCase()
      : canonical === cursor;
    if (!samePath) throw new Error('project cache path contains a link or reparse point');
  }
  return realpath(declaredCacheDir);
};

export const recoverIsolatedProjectTransactions = async ({
  projectIndex,
  recoverTransaction = recoverPendingTransaction,
  resolveProjectCache = resolveProjectScreenplayRoot
}) => {
  const projects = await projectIndex.scanResolvedProjects();
  for (const project of projects) {
    if (project.metadata.storageMode !== 'isolated-project'
      || project.metadata.availability !== 'available') continue;
    if (!await projectIndex.verifyProjectResolution(project)) {
      throw new ProjectRootIndexError(
        503,
        'PROJECT_TRANSACTION_RECOVERY_UNAVAILABLE',
        '项目在事务恢复前发生变化'
      );
    }
    try {
      const projectRoot = await realpath(project.rootPath);
      const declaredCacheDir = resolve(await resolveProjectCache(projectRoot));
      const declaredOffset = relative(projectRoot, declaredCacheDir);
      if (declaredOffset === ''
        || declaredOffset === '..'
        || declaredOffset.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)
        || isAbsolute(declaredOffset)) {
        throw new Error('project cache directory escapes the project root');
      }
      const cacheDir = await resolveExistingCacheDirectory(
        projectRoot,
        declaredCacheDir,
        declaredOffset
      );
      if (cacheDir === null) continue;
      const offset = relative(projectRoot, cacheDir);
      if (offset === ''
        || offset === '..'
        || offset.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)
        || isAbsolute(offset)) {
        throw new Error('project cache directory escapes the project root');
      }
      await recoverTransaction(cacheDir);
    } catch (error) {
      throw new ProjectRootIndexError(
        503,
        'PROJECT_TRANSACTION_RECOVERY_UNAVAILABLE',
        '项目事务暂时无法安全恢复'
      );
    }
  }
};
