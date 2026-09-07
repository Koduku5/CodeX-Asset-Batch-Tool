import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createSoftwareWorkspace } from '../src/server/software-workspace.mjs';
import { MultiSeasonProjects } from '../src/server/multi-season-projects.mjs';
import { SeriesAssetLibrary } from '../src/server/series-assets.mjs';
import { projectEnvelopePaths } from '../src/server/software-workspace/project-envelope.mjs';
import { handleMultiSeasonApiRoute } from '../src/server/routes/api/multi-season-api-routes.mjs';
import { HttpError, exactRequestKeys, serviceHttpError, workspaceHttpError } from '../src/server/server-http.mjs';

const fixture = async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-multi-season-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const engineRoot = join(root, 'engine');
  await mkdir(join(engineRoot, 'assets'), { recursive: true });
  const workspace = createSoftwareWorkspace({ softwareRoot: join(root, 'software'), engineRoot });
  const blocked = new Set();
  const withIdle = async (projectId, operation) => {
    if (blocked.has(projectId)) throw new Error('任务正在运行');
    return operation();
  };
  const service = new MultiSeasonProjects({ workspace, withIdle,
    deleteProject: (id) => withIdle(id, () => workspace.deleteProject(id)) });
  const library = new SeriesAssetLibrary(workspace.workspaceRoot);
  const project = await workspace.createProject('第一季原项目');
  const convert = (seasonNumber = 1) => service.convert({ projectId: project.projectId, seasonNumber, operationId: randomUUID() });
  return { root, workspace, service, library, project, convert, blocked, withIdle };
};

test('conversion preserves workspace files and identity; blank seasons appear without asset seals', async (t) => {
  const { workspace, service, project, convert } = await fixture(t);
  await writeFile(join(project.outputRoot, 'keep.txt'), '用户输出');
  const result = await convert(3);
  assert.equal(result.projectId, project.projectId);
  assert.equal(await readFile(join(project.outputRoot, 'keep.txt'), 'utf8'), '用户输出');
  assert.equal((await workspace.getProject(project.projectId)).projectRoot, project.projectRoot);
  const added = await service.addSeason(result.seriesId, { mode: 'new', projectId: null, seasonNumber: 1, operationId: randomUUID() });
  assert.notEqual(added.projectId, project.projectId);
  const { groups } = await service.list();
  assert.deepEqual(groups[0].seasons.map((season) => season.seasonNumber), [1, 3]);
  assert.ok(groups[0].seasons.every((season) => !season.sealed));
  assert.equal(groups[0].name, project.displayName);
});

test('idempotent conversion and adding do not duplicate projects or groups', async (t) => {
  const { workspace, service, project } = await fixture(t);
  const input = { projectId: project.projectId, seasonNumber: 1, operationId: randomUUID() };
  const first = await service.convert(input);
  assert.deepEqual(await service.convert(input), first);
  const add = { mode: 'new', projectId: null, seasonNumber: 2, operationId: randomUUID() };
  const second = await service.addSeason(first.seriesId, add);
  assert.deepEqual(await service.addSeason(first.seriesId, add), second);
  assert.equal((await workspace.listProjects()).length, 2);
  assert.equal((await service.list()).groups.length, 1);
  await assert.rejects(service.addSeason(first.seriesId, { ...add, seasonNumber: 3 }), { code: 'OPERATION_CONFLICT' });
});

test('conversion recovers an interrupted empty library directory without hiding other projects', async (t) => {
  const { service, library, project } = await fixture(t);
  const operationId = randomUUID();
  const seriesId = `series-${operationId}`;
  await mkdir(await library.path(seriesId), { recursive: true });
  assert.equal((await service.list()).groups.length, 0);
  await service.convert({ projectId: project.projectId, seasonNumber: 1, operationId });
  await service.rename(seriesId, '保留已改名的资产库');
  await library.create('不能覆盖的旧名称', seriesId);
  assert.equal((await library.read(seriesId)).name, '保留已改名的资产库');
});

test('new-season creation commits membership with its workspace, and recovers lost response', async (t) => {
  const { workspace, service, convert } = await fixture(t);
  const group = await convert();
  const original = workspace.createProject.bind(workspace);
  let interrupted = false;
  workspace.createProject = async (...args) => {
    await original(...args);
    interrupted = true;
    throw new Error('lost response after commit');
  };
  const input = { mode: 'new', projectId: null, seasonNumber: 2, operationId: randomUUID() };
  await assert.rejects(service.addSeason(group.seriesId, input), /lost response/);
  assert.ok(interrupted);
  assert.equal((await service.list()).groups[0].seasons.length, 2);
  workspace.createProject = original;
  await service.addSeason(group.seriesId, input);
  assert.equal((await workspace.listProjects()).length, 2);
});

test('concurrent new and legacy settings writes cannot claim the same season', async (t) => {
  const { workspace, service, convert } = await fixture(t);
  const group = await convert();
  const a = await workspace.createProject('待并入 A');
  const b = await workspace.createProject('待并入 B');
  const results = await Promise.allSettled([
    service.addSeason(group.seriesId, { mode: 'existing', projectId: a.projectId, seasonNumber: 2, operationId: randomUUID() }),
    workspace.configureSeriesAssets(b.projectId, { enabled: true, seriesId: group.seriesId, seasonNumber: 2 }),
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.find((result) => result.status === 'rejected').reason.code, 'SEASON_NUMBER_CONFLICT');
});

test('merge preserves contents, rename changes parent only, and renumber rejects sealed or duplicate seasons', async (t) => {
  const { workspace, service, library, project, convert } = await fixture(t);
  const group = await convert();
  const other = await workspace.createProject('独立项目');
  await writeFile(join(other.screenplayRoot, '原剧本.txt'), '剧情');
  await service.addSeason(group.seriesId, { mode: 'existing', projectId: other.projectId, seasonNumber: 2, operationId: randomUUID() });
  await service.rename(group.seriesId, '多季新名称');
  assert.equal((await workspace.getProject(project.projectId)).displayName, project.displayName);
  assert.equal(await readFile(join(other.screenplayRoot, '原剧本.txt'), 'utf8'), '剧情');
  await assert.rejects(service.renumber(group.seriesId, other.projectId, 1), { code: 'SEASON_NUMBER_CONFLICT' });
  await service.renumber(group.seriesId, other.projectId, 4);
  const data = await library.read(group.seriesId);
  data.seasons.push({ projectId: other.projectId, seasonNumber: 4, sealId: 'seal-1', assets: [] });
  await writeFile(join(await library.path(group.seriesId), 'library.json'), JSON.stringify(data));
  await assert.rejects(service.renumber(group.seriesId, other.projectId, 5), { code: 'SEASON_SEALED' });
  await assert.rejects(workspace.configureSeriesAssets(other.projectId, { enabled: false }), { code: 'SEASON_DETACH_UNSUPPORTED' });
});

test('legacy duplicate season numbers remain visible with conflict labels', async (t) => {
  const { workspace, service, project, convert } = await fixture(t);
  const group = await convert();
  const other = await workspace.createProject('历史重复季');
  const { metadataPath } = projectEnvelopePaths(other.projectRoot);
  const metadata = JSON.parse(await readFile(metadataPath, 'utf8'));
  metadata.seriesAssets = (await workspace.getProject(project.projectId)).seriesAssets;
  await writeFile(metadataPath, JSON.stringify(metadata));
  const { groups } = await service.list();
  assert.equal(groups[0].seriesId, group.seriesId);
  assert.equal(groups[0].seasons.length, 2);
  assert.ok(groups[0].seasons.every((season) => season.conflict));
});

test('running project cannot convert, and invalid season numbers create no group', async (t) => {
  const { service, project, blocked, convert } = await fixture(t);
  blocked.add(project.projectId);
  await assert.rejects(convert(), /任务正在运行/);
  blocked.clear();
  for (const season of [0, 1.5, 10001, '2']) await assert.rejects(convert(season), { code: 'SERIES_SETTINGS_INVALID' });
  assert.equal((await service.list()).groups.length, 0);
});

test('single season deletion preserves group and historical library; empty groups remain selectable', async (t) => {
  const { workspace, service, library, project, convert } = await fixture(t);
  const group = await convert();
  await workspace.deleteProject(project.projectId);
  assert.equal((await library.read(group.seriesId)).name, project.displayName);
  assert.equal((await service.list()).groups[0].seasons.length, 0);
});

test('whole-project deletion validates confirmed membership and checks all running members first', async (t) => {
  const { service, project, blocked, convert } = await fixture(t);
  const group = await convert();
  const next = await service.addSeason(group.seriesId, { mode: 'new', projectId: null, seasonNumber: 2, operationId: randomUUID() });
  await assert.rejects(service.remove(group.seriesId, randomUUID(), [project.projectId]), { code: 'SERIES_MEMBERS_CHANGED' });
  blocked.add(next.projectId);
  await assert.rejects(service.remove(group.seriesId, randomUUID(), [project.projectId, next.projectId]), /任务正在运行/);
  assert.equal((await service.list()).groups[0].seasons.length, 2);
});

test('partial deletion survives service restart and retries only remaining members', async (t) => {
  const { workspace, service, project, withIdle, convert } = await fixture(t);
  const group = await convert();
  const next = await service.addSeason(group.seriesId, { mode: 'new', projectId: null, seasonNumber: 2, operationId: randomUUID() });
  const operationId = randomUUID();
  service.deleteProject = async (id) => { if (id === next.projectId) throw new Error('文件占用'); return workspace.deleteProject(id); };
  await assert.rejects(service.remove(group.seriesId, operationId, [project.projectId, next.projectId]), { code: 'SERIES_DELETE_INCOMPLETE' });
  const { groups } = await service.list();
  assert.equal(groups[0].deleting, true);
  assert.equal(groups[0].deletionOperationId, operationId);
  assert.deepEqual(groups[0].deletionProjectIds, [project.projectId, next.projectId]);
  assert.deepEqual(groups[0].seasons.map((season) => season.projectId), [next.projectId]);
  await assert.rejects(service.addSeason(group.seriesId, { mode: 'new', projectId: null, seasonNumber: 3, operationId: randomUUID() }), { code: 'SERIES_DELETING' });
  const calls = [];
  const resumed = new MultiSeasonProjects({ workspace, withIdle, deleteProject: async (id) => { calls.push(id); return workspace.deleteProject(id); } });
  const deleted = await resumed.remove(group.seriesId, operationId, [project.projectId, next.projectId]);
  assert.deepEqual(calls, [next.projectId]);
  assert.equal(deleted.deleted, true);
  assert.deepEqual(await resumed.remove(group.seriesId, operationId, [project.projectId, next.projectId]), deleted);
  assert.equal((await resumed.list()).groups.length, 0);
});

test('interrupted library cleanup keeps a discoverable parent and resumes with the original operation', async (t) => {
  const { workspace, service, library, project, convert } = await fixture(t);
  const { seriesId } = await convert();
  const operationId = randomUUID();
  const projectIds = [project.projectId];
  await workspace.deleteProject(project.projectId);
  const recordRoot = join(workspace.workspaceRoot, 'multi-season-operations');
  await mkdir(recordRoot, { recursive: true });
  await writeFile(join(recordRoot, `${operationId}.json`), JSON.stringify({
    input: { action: 'delete', seriesId, operationId, expectedProjectIds: projectIds },
    prepared: { projectIds, libraryRemovalStarted: true },
  }));
  await writeFile(join(library.root, `${seriesId}.deletion.json`), JSON.stringify({
    seriesId, name: project.displayName, deletionOperationId: operationId, deletionProjectIds: projectIds,
  }));
  await rename(await library.path(seriesId), join(library.root, `.deleting-${seriesId}`));
  const { groups } = await service.list();
  assert.equal(groups[0].deleting, true);
  assert.equal(groups[0].deletionOperationId, operationId);
  assert.deepEqual(groups[0].seasons, []);
  await service.remove(seriesId, groups[0].deletionOperationId, groups[0].deletionProjectIds);
  assert.equal((await service.list()).groups.length, 0);
});

test('delete retry never removes a replacement workspace with the same project id', async (t) => {
  const { workspace, service, project, convert } = await fixture(t);
  const { seriesId } = await convert();
  const operationId = randomUUID();
  service.deleteProject = async () => { throw new Error('文件占用'); };
  await assert.rejects(service.remove(seriesId, operationId, [project.projectId]), { code: 'SERIES_DELETE_INCOMPLETE' });
  await workspace.deleteProject(project.projectId);
  const replacement = await workspace.createProject(project.displayName);
  service.deleteProject = (id) => workspace.deleteProject(id);
  await assert.rejects(service.remove(seriesId, operationId, [project.projectId]), /身份已改变/);
  assert.equal((await workspace.getProject(replacement.projectId)).createdAt, replacement.createdAt);
});

test('HTTP route validates methods, unknown fields, errors and returns navigation without local paths', async (t) => {
  const { workspace, project, withIdle } = await fixture(t);
  const services = { softwareWorkspace: workspace, taskRunner: { withProjectIdle: withIdle }, ensureReady: async () => {} };
  let response;
  const context = { HttpError, exactRequestKeys, serviceHttpError, workspaceHttpError,
    readJsonBody: async (request) => request.body,
    requireMethod: (request, ...allowed) => { if (!allowed.includes(request.method)) throw new HttpError(405, 'METHOD_NOT_ALLOWED', '方法不支持'); },
    sendJson: (_response, status, value) => { response = { status, value }; },
  };
  const route = (method, pathname, body) => handleMultiSeasonApiRoute({ request: { method, body }, response: {}, pathname, services, context });
  await route('POST', '/api/multi-season-projects', { projectId: project.projectId, seasonNumber: 1, operationId: randomUUID() });
  assert.equal(response.status, 200);
  await route('GET', '/api/multi-season-projects');
  assert.equal(response.value.data.groups[0].seasons[0].projectId, project.projectId);
  assert.ok(!JSON.stringify(response).includes(workspace.softwareRoot));
  await assert.rejects(route('POST', '/api/multi-season-projects', { bad: true }), { status: 400 });
  await assert.rejects(route('PUT', '/api/multi-season-projects'), { status: 405 });
});
