import { randomUUID } from 'node:crypto';
import { realpath, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { SoftwareWorkspaceError, fail } from './contracts.mjs';
import {
  assertPathInside,
  assertPlainExistingEntry,
  assertSafeTargetChain,
  assertTreeHasNoReparsePoints,
  samePath
} from './path-safety.mjs';
import { renameWithRetry } from './rename-retry.mjs';

async function commitProjectDeletion({
  softwareRoot,
  projectsRoot,
  canonicalProjectsRoot,
  projectId,
  projectRoot,
  renameProjectTree,
  removeProjectTree
}) {
  await assertTreeHasNoReparsePoints(projectRoot, `项目 ${projectId}`);
  const deletionName = `.deleting-${projectId}-${randomUUID()}`;
  const deletionRoot = join(projectsRoot, deletionName);
  assertPathInside(softwareRoot, deletionRoot, `项目 ${projectId} 的删除暂存目录`);
  await assertSafeTargetChain(softwareRoot, deletionRoot, `项目 ${projectId} 的删除暂存目录`);
  try {
    await renameWithRetry(projectRoot, deletionRoot, {
      renameImpl: renameProjectTree,
      maxRetries: 3
    });
    const deletionInfo = await assertPlainExistingEntry(
      deletionRoot,
      `项目 ${projectId} 的删除暂存目录`,
      'directory'
    );
    const canonicalDeletionRoot = await realpath(deletionRoot);
    if (!deletionInfo.isDirectory() || !samePath(canonicalDeletionRoot, join(canonicalProjectsRoot, deletionName))) {
      fail('PATH_OUTSIDE_SOFTWARE_ROOT', `项目 ${projectId} 的删除暂存目录越过隔离边界`);
    }
    // The deletion namespace is the commit point; recovery finishes interrupted removal.
    await removeProjectTree(deletionRoot, { recursive: true, force: false, maxRetries: 3, retryDelay: 25 });
  } catch (error) {
    if (error instanceof SoftwareWorkspaceError) throw error;
    fail('PROJECT_DELETE_FAILED', `项目 ${projectId} 删除失败`, error);
  }
}

export function createProjectDeletion(workspace, options = {}) {
  const renameProjectTree = options.renameProjectTreeImpl ?? rename;
  const removeProjectTree = options.removeProjectTreeImpl ?? rm;
  if (typeof renameProjectTree !== 'function') {
    fail('INVALID_OPTION', 'renameProjectTreeImpl 必须是函数');
  }
  if (typeof removeProjectTree !== 'function') {
    fail('INVALID_OPTION', 'removeProjectTreeImpl 必须是函数');
  }
  const { softwareRoot, projectsRoot } = workspace;
  return Object.freeze({
    commit: (projectId, projectRoot, canonicalProjectsRoot) => commitProjectDeletion({
      softwareRoot,
      projectsRoot,
      canonicalProjectsRoot,
      projectId,
      projectRoot,
      renameProjectTree,
      removeProjectTree
    })
  });
}
