import { MultiSeasonProjects } from '../../multi-season-projects.mjs';
import { deleteManagedProject } from './project-deletion-operation.mjs';
import { preflightSeasonMigration, SeasonMigrationError } from '../../season-migration-preflight.mjs';

export const handleMultiSeasonApiRoute = async ({ request, response, pathname, services, context }) => {
  if (!pathname.startsWith('/api/multi-season-projects')) return false;
  const { HttpError, readJsonBody, exactRequestKeys, requireMethod, sendJson, serviceHttpError, workspaceHttpError } = context;
  if (!services.softwareWorkspace || !services.taskRunner?.withProjectIdle) {
    throw new HttpError(503, 'WORKSPACE_UNAVAILABLE', '多季项目服务未就绪');
  }
  await services.ensureReady();
  const service = new MultiSeasonProjects({ workspace: services.softwareWorkspace,
    withIdle: (projectId, operation) => services.taskRunner.withProjectIdle(projectId, operation),
    deleteProject: (projectId) => deleteManagedProject(services, projectId, HttpError),
  });
  let data;
  try {
    if (pathname === '/api/multi-season-projects/preflight') {
      requireMethod(request, 'POST');
      const input = exactRequestKeys(await readJsonBody(request), ['projectId', 'seasonNumber'], '转换预检');
      data = await preflightSeasonMigration(await services.softwareWorkspace.getProject(input.projectId), input.seasonNumber);
      sendJson(response, 200, { ok: true, data });
      return true;
    } else if (pathname === '/api/multi-season-projects') {
      requireMethod(request, 'GET', 'POST');
      data = request.method === 'GET' ? await service.list()
        : await service.convert(exactRequestKeys(await readJsonBody(request), ['projectId', 'seasonNumber', 'operationId', 'expectedPlanHash'], '设为多季项目'));
    } else {
      const match = pathname.match(/^\/api\/multi-season-projects\/(series-[a-f0-9-]{36})(?:\/(seasons)(?:\/([a-z0-9-]+))?)?$/u);
      if (!match) throw new HttpError(404, 'NOT_FOUND', '未知多季项目端点');
      const [, seriesId, resource, projectId] = match;
      if (resource === 'seasons' && projectId) {
        requireMethod(request, 'PATCH');
        const input = exactRequestKeys(await readJsonBody(request), ['seasonNumber'], '修改季号');
        data = await service.renumber(seriesId, projectId, input.seasonNumber);
      } else if (resource === 'seasons') {
        requireMethod(request, 'POST');
        const input = exactRequestKeys(await readJsonBody(request), ['mode', 'projectId', 'seasonNumber', 'operationId'], '添加季');
        data = await service.addSeason(seriesId, input);
      } else if (request.method === 'DELETE') {
        const input = exactRequestKeys(await readJsonBody(request), ['operationId', 'expectedProjectIds'], '删除多季项目');
        data = await service.remove(seriesId, input.operationId, input.expectedProjectIds);
      } else {
        requireMethod(request, 'PATCH');
        const input = exactRequestKeys(await readJsonBody(request), ['name'], '重命名多季项目');
        data = await service.rename(seriesId, input.name);
      }
    }
  } catch (error) {
    if (error instanceof SeasonMigrationError) throw new HttpError(error.status, error.code, error.message);
    const converted = serviceHttpError(error);
    if (converted !== error) throw converted;
    throw workspaceHttpError(error);
  }
  if (data?.projectId && services.seriesProductionService) {
    data = { ...data, production: await services.seriesProductionService.sync(data.projectId) };
  }
  sendJson(response, 200, { ok: true, data });
  return true;
};
