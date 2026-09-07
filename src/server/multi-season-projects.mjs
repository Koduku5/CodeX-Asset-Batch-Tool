import { mkdir, readFile, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { SeriesAssetLibrary, normalizeSeriesSettings, withSeriesPublication } from './series-assets.mjs';
import { withSeasonMembership } from './multi-season-membership.mjs';
import { writeJsonFileAtomic } from './storage/atomic-json-file.mjs';
import { assertSafeTargetChain, assertTreeHasNoReparsePoints, lstatOrNull } from './software-workspace/path-safety.mjs';
import { fail, validateDisplayName, projectIdFromDisplayName } from './software-workspace/contracts.mjs';
import { assertProjectSeriesMutable } from './series-project-mutability.mjs';
import { prepareSeasonMigration } from './season-migration.mjs';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const validateSeason = (seriesId, seasonNumber) => normalizeSeriesSettings({ enabled: true, seriesId, seasonNumber });

export class MultiSeasonProjects {
  constructor({ workspace, withIdle, deleteProject }) {
    this.workspace = workspace;
    this.library = new SeriesAssetLibrary(workspace.workspaceRoot);
    this.withIdle = withIdle;
    this.deleteProject = deleteProject;
  }
  async list() {
    return withSeasonMembership(this.workspace, async () => {
      const projects = await this.workspace.listProjects();
      await assertSafeTargetChain(this.workspace.workspaceRoot, this.library.root, '多季项目目录');
      const catalog = await readdir(this.library.root).catch((error) => { if (error.code === 'ENOENT') return []; throw error; });
      const groups = await Promise.all(catalog.filter((id) => /^series-[a-f0-9-]{36}$/u.test(id)).map(async (seriesId) => {
        let data;
        try { data = await this.library.read(seriesId); }
        catch (error) {
          if (error.code === 'ENOENT' && !projects.some((project) => project.seriesAssets?.seriesId === seriesId)) return null;
          throw error;
        }
        const members = projects.filter((project) => project.seriesAssets?.enabled
          && project.seriesAssets.seriesId === seriesId);
        return { seriesId, name: data.name, deleting: Boolean(data.managementDeletion),
          ...(data.managementDeletion?.operationId ? { deletionOperationId: data.managementDeletion.operationId,
            deletionProjectIds: data.managementDeletion.projectIds } : {}),
          seasons: members.map((project) => ({ projectId: project.projectId, name: project.displayName,
            seasonNumber: project.seriesAssets.seasonNumber,
            sealed: data.seasons.some((season) => season.projectId === project.projectId),
            conflict: members.some((other) => other.projectId !== project.projectId
              && other.seriesAssets.seasonNumber === project.seriesAssets.seasonNumber),
          })).sort((a, b) => a.seasonNumber - b.seasonNumber || a.projectId.localeCompare(b.projectId)) };
      })).then((items) => items.filter(Boolean));
      // Keep the parent discoverable if the process stopped during asset-library cleanup.
      for (const entry of catalog.filter((id) => /^series-[a-f0-9-]{36}\.deletion\.json$/u.test(id))) {
        const marker = join(this.library.root, entry);
        await assertSafeTargetChain(this.workspace.workspaceRoot, marker, '多季项目删除记录');
        const pending = JSON.parse(await readFile(marker, 'utf8'));
        if (entry !== `${pending.seriesId}.deletion.json` || !UUID.test(pending.deletionOperationId ?? '')
          || typeof pending.name !== 'string' || !Array.isArray(pending.deletionProjectIds)) {
          fail('SERIES_STATE_INVALID', '多季项目删除记录无效');
        }
        if (!groups.some((group) => group.seriesId === pending.seriesId)) {
          groups.push({ ...pending, deleting: true, seasons: [] });
        }
      }
      return { groups };
    });
  }
  async updateLibrary(seriesId, operation) {
    return withSeriesPublication(this.workspace.workspaceRoot, seriesId, async () => {
      const data = await this.library.read(seriesId);
      await operation(data);
      await writeJsonFileAtomic(join(await this.library.path(seriesId), 'library.json'), data);
      return data;
    });
  }
  async operation(input, action) {
    if (!UUID.test(input.operationId ?? '')) fail('INVALID_OPERATION_ID', '操作编号无效');
    return withSeasonMembership(this.workspace, async () => {
      const root = join(this.workspace.workspaceRoot, 'multi-season-operations');
      await assertSafeTargetChain(this.workspace.workspaceRoot, root, '多季操作记录');
      await mkdir(root, { recursive: true });
      const path = join(root, `${input.operationId}.json`);
      await assertSafeTargetChain(this.workspace.workspaceRoot, path, '多季操作记录');
      let record;
      try { record = JSON.parse(await readFile(path, 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (record && JSON.stringify(record.input) !== JSON.stringify(input)) {
        fail('OPERATION_CONFLICT', '此操作内容已改变，请重新打开操作窗口');
      }
      if (record?.result) return record.result;
      if (!record) { record = { input, prepared: {} }; await writeJsonFileAtomic(path, record); }
      const checkpoint = () => writeJsonFileAtomic(path, record);
      record.result = await action(record.prepared, checkpoint);
      await checkpoint();
      return record.result;
    });
  }
  async convert(input) {
    return this.operation({ action: 'convert', ...input }, async (prepared, checkpoint) => {
      validateSeason(`series-${input.operationId}`, input.seasonNumber);
      const migrationPlan = await prepareSeasonMigration(await this.workspace.getProject(input.projectId), input.seasonNumber, input.expectedPlanHash);
      return this.withIdle(input.projectId, async () => {
        const project = await this.workspace.getProject(input.projectId);
        if (project.seriesAssets?.enabled) {
          if (project.seriesAssets.seriesId === prepared.seriesId && project.seriesAssets.seasonNumber === input.seasonNumber) {
            return { seriesId: prepared.seriesId, projectId: project.projectId };
          }
          fail('PROJECT_ALREADY_SEASON', '此项目已属于多季项目，请刷新');
        }
        const seriesId = `series-${input.operationId}`;
        validateSeason(seriesId, input.seasonNumber);
        await assertProjectSeriesMutable(project);
        prepared.seriesId = seriesId;
        await checkpoint();
        await this.library.create(project.displayName, seriesId);
        await this.workspace.configureSeriesAssets(project.projectId, validateSeason(seriesId, input.seasonNumber), { migrationPlan, ownsExecutionLease: true });
        return { seriesId, projectId: project.projectId };
      });
    });
  }
  async addSeason(seriesId, input) {
    return this.operation({ action: 'add', seriesId, ...input }, async (prepared, checkpoint) => {
      const settings = validateSeason(seriesId, input.seasonNumber);
      const group = await this.library.read(seriesId);
      if (group.managementDeletion) fail('SERIES_DELETING', '此多季项目正在删除');
      const projects = await this.workspace.listProjects();
      const conflict = projects.find((project) => project.seriesAssets?.enabled
        && project.seriesAssets.seriesId === seriesId && project.seriesAssets.seasonNumber === input.seasonNumber);
      if (conflict) {
        if (conflict.projectId === prepared.projectId) return { seriesId, projectId: conflict.projectId };
        fail('SEASON_NUMBER_CONFLICT', `第 ${input.seasonNumber} 季已存在`);
      }
      if (input.mode !== 'new' && input.mode !== 'existing') fail('INVALID_SEASON_MODE', '请选择新建季或并入项目');
      if (!prepared.projectId) {
        prepared.displayName = `${group.name.slice(0, 36)} 第${input.seasonNumber}季 ${input.operationId.slice(0, 8)}`;
        prepared.projectId = input.mode === 'existing' ? input.projectId : projectIdFromDisplayName(prepared.displayName);
        if (input.mode === 'new' && projects.some((project) => project.projectId === prepared.projectId)) {
          fail('PROJECT_EXISTS', '目标工作区已存在，请重新打开添加季窗口');
        }
        await checkpoint();
      }
      if (input.mode === 'new' && !projects.some((project) => project.projectId === prepared.projectId)) {
        const created = await this.workspace.createProject(prepared.displayName, { seriesAssets: settings });
        return { seriesId, projectId: created.projectId };
      }
      const migrationPlan = await prepareSeasonMigration(await this.workspace.getProject(prepared.projectId), input.seasonNumber);
      return this.withIdle(prepared.projectId, async () => {
        const project = await this.workspace.getProject(prepared.projectId);
        if (project.seriesAssets?.enabled) fail('PROJECT_ALREADY_SEASON', '此项目已属于多季项目');
        await this.workspace.configureSeriesAssets(project.projectId, settings, { migrationPlan, ownsExecutionLease: true });
        return { seriesId, projectId: project.projectId };
      });
    });
  }
  async rename(seriesId, name) {
    validateDisplayName(name, 80);
    return withSeasonMembership(this.workspace, async () => {
      await this.updateLibrary(seriesId, (data) => {
        if (data.managementDeletion) fail('SERIES_DELETING', '此多季项目正在删除');
        data.name = name;
      });
      return { seriesId, name };
    });
  }
  async renumber(seriesId, projectId, seasonNumber) {
    return withSeasonMembership(this.workspace, () => this.withIdle(projectId, async () => {
      const project = await this.workspace.getProject(projectId);
      if (project.seriesAssets?.seriesId !== seriesId) fail('SEASON_NOT_FOUND', '本季不属于当前项目');
      await this.workspace.configureSeriesAssets(projectId, validateSeason(seriesId, seasonNumber));
      return { seriesId, projectId };
    }));
  }
  async remove(seriesId, operationId, expectedProjectIds) {
    return this.operation({ action: 'delete', seriesId, operationId, expectedProjectIds }, async (prepared, checkpoint) => {
      const path = await this.library.path(seriesId);
      const staging = join(this.library.root, `.deleting-${seriesId}`);
      const marker = join(this.library.root, `${seriesId}.deletion.json`);
      await assertSafeTargetChain(this.workspace.workspaceRoot, staging, '多季项目删除暂存');
      await assertSafeTargetChain(this.workspace.workspaceRoot, marker, '多季项目删除记录');
      if (prepared.libraryRemoved) {
        await rm(marker, { force: true });
        return { seriesId, deleted: true, deletedProjectIds: prepared.projectIds };
      }
      if (prepared.libraryRemovalStarted && !await lstatOrNull(path)) {
        if (await lstatOrNull(staging)) {
          await assertTreeHasNoReparsePoints(staging, '多季项目删除暂存');
          await rm(staging, { recursive: true, force: false });
        }
        prepared.libraryRemoved = true;
        await checkpoint();
        await rm(marker, { force: true });
        return { seriesId, deleted: true, deletedProjectIds: prepared.projectIds };
      }
      const projects = await this.workspace.listProjects();
      const members = projects.filter((project) => project.seriesAssets?.seriesId === seriesId);
      if (!prepared.projectIds) {
        if (!Array.isArray(expectedProjectIds) || JSON.stringify([...expectedProjectIds].sort()) !== JSON.stringify(members.map((p) => p.projectId).sort())) {
          fail('SERIES_MEMBERS_CHANGED', '项目中的季已变化，请重新确认删除范围');
        }
        // Check all members before committing any deletion; actual deletion rechecks its own admission.
        for (const member of members) await this.withIdle(member.projectId, async () => {});
        prepared.projectIds = members.map((member) => member.projectId);
        prepared.createdAt = Object.fromEntries(members.map((member) => [member.projectId, member.createdAt]));
        await checkpoint();
      }
      const group = await this.updateLibrary(seriesId, (data) => {
        data.managementDeletion = { operationId, projectIds: expectedProjectIds };
      });
      const deletedProjectIds = [];
      const remaining = [];
      for (const projectId of prepared.projectIds) {
        const project = projects.find((project) => project.projectId === projectId);
        if (!project) { deletedProjectIds.push(projectId); continue; }
        if (project.seriesAssets?.seriesId !== seriesId || project.createdAt !== prepared.createdAt?.[projectId]) {
          remaining.push({ projectId, message: '季工作区身份已改变，已停止删除此项' });
          continue;
        }
        try { await this.deleteProject(projectId); deletedProjectIds.push(projectId); }
        catch (error) { remaining.push({ projectId, message: error.message }); }
      }
      if (remaining.length) {
        // An incomplete result is not a success receipt: the same operation can retry remaining members.
        fail('SERIES_DELETE_INCOMPLETE', `部分季删除失败，可重试：${remaining.map((item) => `${item.projectId}（${item.message}）`).join('；')}`);
      }
      await assertTreeHasNoReparsePoints(path, '多季项目资产库');
      prepared.libraryRemovalStarted = true;
      await checkpoint();
      await writeJsonFileAtomic(marker, { seriesId, name: group.name, deletionOperationId: operationId,
        deletionProjectIds: expectedProjectIds });
      await rename(path, staging);
      await rm(staging, { recursive: true, force: false });
      prepared.libraryRemoved = true;
      await checkpoint();
      await rm(marker, { force: true });
      return { seriesId, deleted: true, deletedProjectIds };
    });
  }
}
