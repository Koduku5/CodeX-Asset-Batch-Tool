import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { withMergePartitionPublication } from './screenplay-pipeline/merge-lock-execution.mjs';
import { assertSafeTargetChain } from './software-workspace/path-safety.mjs';
import { fail } from './software-workspace/contracts.mjs';

const scope = new AsyncLocalStorage();
export const withSeasonMembership = async (workspace, operation) => {
  await workspace.initialize();
  const path = join(workspace.workspaceRoot, 'multi-season-membership.lock');
  if (scope.getStore()?.has(path)) return operation();
  await assertSafeTargetChain(workspace.workspaceRoot, path, '多季项目锁');
  return withMergePartitionPublication(path, () => scope.run(new Set([path]), operation));
};

export const assertSeasonMembership = async (workspace, project, next, library) => {
  const previous = project.seriesAssets;
  if (previous?.enabled && (!next.enabled || next.seriesId !== previous.seriesId)) {
    fail('SEASON_DETACH_UNSUPPORTED', '本次不支持将季移出或改到其他多季项目');
  }
  if (!next.enabled) return;
  const data = await library.read(next.seriesId);
  if (previous?.enabled && previous.seasonNumber !== next.seasonNumber) {
    const published = await readFile(join(project.projectRoot, 'cache/screenplay/正式资产.json'), 'utf8')
      .then((text) => JSON.parse(text).assets?.length > 0)
      .catch((error) => { if (error.code === 'ENOENT') return false; throw error; });
    if (published) fail('SEASON_SEALED', '本季已发布资产，不能修改季号');
  }
  if (data.managementDeletion) fail('SERIES_DELETING', '此多季项目正在删除，请先完成删除');
  if (previous?.enabled && previous.seasonNumber !== next.seasonNumber
    && data.seasons.some((season) => season.projectId === project.projectId)) {
    fail('SEASON_SEALED', '本季已有跨季封板记录，不能修改季号');
  }
  const projects = await workspace.listProjects();
  if (projects.some((item) => item.projectId !== project.projectId && item.seriesAssets?.enabled
    && item.seriesAssets.seriesId === next.seriesId && item.seriesAssets.seasonNumber === next.seasonNumber)) {
    // Reading old duplicate memberships remains possible; changing to a duplicate does not.
    if (previous?.enabled && previous.seriesId === next.seriesId && previous.seasonNumber === next.seasonNumber) return;
    fail('SEASON_NUMBER_CONFLICT', `第 ${next.seasonNumber} 季已存在，请使用其他季号`);
  }
};
