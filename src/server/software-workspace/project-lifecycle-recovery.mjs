import { readdir, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { fail, validateProjectId } from './contracts.mjs';
import {
  assertPathInside,
  assertPlainExistingEntry,
  assertSafeTargetChain,
  assertTreeHasNoReparsePoints,
  lstatOrNull,
  samePath
} from './path-safety.mjs';

const UUID_SOURCE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const CREATING_PATTERN = new RegExp(`^\\.creating-(.{1,64})-(${UUID_SOURCE})$`, 'u');
const DELETING_PATTERN = new RegExp(`^\\.deleting-(.{1,64})-(${UUID_SOURCE})$`, 'u');

const parseEntry = (name) => {
  const creating = name.match(CREATING_PATTERN);
  const deleting = name.match(DELETING_PATTERN);
  const matched = creating ?? deleting;
  if (!matched) return null;
  try {
    validateProjectId(matched[1]);
  } catch {
    fail('PROJECT_RECOVERY_REQUIRED', `项目生命周期暂存目录名称无效：${name}`);
  }
  return Object.freeze({
    kind: creating ? 'creating' : 'deleting',
    projectId: matched[1],
    name
  });
};

export async function assertNoPendingProjectDeletion(projectsRoot, projectId) {
  const prefix = `.deleting-${projectId}-`;
  if ((await readdir(projectsRoot, { withFileTypes: true })).some((entry) => entry.name.startsWith(prefix))) {
    fail('PROJECT_DELETE_PENDING', `项目 ${projectId} 的已提交删除仍待恢复完成，禁止重建同编号项目`);
  }
}

export async function recoverProjectLifecycle({ softwareRoot, projectsRoot }) {
  await assertSafeTargetChain(softwareRoot, projectsRoot, 'projectsRoot');
  const [canonicalSoftwareRoot, canonicalProjectsRoot] = await Promise.all([
    realpath(softwareRoot),
    realpath(projectsRoot)
  ]);
  if (!samePath(canonicalProjectsRoot, join(canonicalSoftwareRoot, 'workspace', 'projects'))) {
    fail('PROJECT_RECOVERY_REQUIRED', '项目恢复目录未指向软件工作区');
  }
  const entries = (await readdir(projectsRoot, { withFileTypes: true }))
    .map((entry) => ({ entry, recovery: parseEntry(entry.name) }))
    .filter(({ recovery }) => recovery !== null)
    .sort((left, right) => left.entry.name.localeCompare(right.entry.name));
  const deletingCounts = new Map();
  for (const { recovery } of entries) {
    if (recovery.kind !== 'deleting') continue;
    deletingCounts.set(recovery.projectId, (deletingCounts.get(recovery.projectId) ?? 0) + 1);
  }
  for (const [projectId, count] of deletingCounts) {
    if (count > 1) {
      fail('PROJECT_RECOVERY_REQUIRED', `项目 ${projectId} 存在多个删除暂存版本，禁止自动选择`);
    }
  }

  const outcomes = [];
  for (const { entry, recovery } of entries) {
    const stagedRoot = join(projectsRoot, entry.name);
    assertPathInside(softwareRoot, stagedRoot, `项目 ${recovery.projectId} 生命周期暂存目录`);
    const info = await assertPlainExistingEntry(stagedRoot, entry.name, 'directory');
    const canonical = await realpath(stagedRoot);
    if (
      !entry.isDirectory()
      || !info.isDirectory()
      || !samePath(canonical, join(canonicalProjectsRoot, entry.name))
    ) {
      fail('PROJECT_RECOVERY_REQUIRED', `项目生命周期暂存目录不安全：${entry.name}`);
    }
    await assertTreeHasNoReparsePoints(stagedRoot, entry.name);

    if (recovery.kind === 'creating') {
      await rm(stagedRoot, { recursive: true, force: true });
      outcomes.push({ projectId: recovery.projectId, outcome: 'discarded-uncommitted-create' });
      continue;
    }

    const projectRoot = join(projectsRoot, recovery.projectId);
    assertPathInside(softwareRoot, projectRoot, `项目 ${recovery.projectId}`);
    if (await lstatOrNull(projectRoot)) {
      fail('PROJECT_RECOVERY_REQUIRED', `项目 ${recovery.projectId} 同时存在正式目录和删除暂存目录`);
    }
    // Renaming into `.deleting-*` is the delete commit point. The recursive
    // removal may already be partial after a crash, so restoring this tree can
    // publish a corrupt project. Finish the committed deletion instead.
    await rm(stagedRoot, { recursive: true, force: true });
    outcomes.push({ projectId: recovery.projectId, outcome: 'completed-interrupted-delete' });
  }
  return Object.freeze(outcomes);
}
