import { readAssetImportance } from '../../asset-importance-service.mjs';

export async function handleAssetImportanceApiRoute({ request, response, pathname, services, context }) {
  const match = pathname.match(/^\/api\/projects\/([^/]+)\/asset-importance(?:\/(retry))?$/u);
  if (!match) return false;
  const { requireMethod, readJsonBody, exactRequestKeys, sendJson, serviceHttpError, HttpError } = context;
  const [, projectId, operation] = match;
  requireMethod(request, operation ? 'POST' : 'GET');
  await services.ensureReady();
  try {
    const project = await services.softwareWorkspace.getProject(projectId);
    let data;
    if (!operation) {
      const query = new URL(request.url, 'http://localhost').searchParams;
      data = await readAssetImportance(project.projectRoot, Object.fromEntries(query));
    }
    else {
      const input = await readJsonBody(request);
      exactRequestKeys(input, ['operationId']);
      if (!services.taskRunner?.withProjectIdle) throw new HttpError(503, 'PROJECT_EXECUTION_UNAVAILABLE', '项目执行协调器尚未启用');
      data = await services.taskRunner.withProjectIdle(projectId, () => services.screenplayPipelineSupervisor.retryImportance({ projectId, operationId: input.operationId }));
    }
    sendJson(response, 200, data);
  } catch (error) { throw serviceHttpError(error); }
  return true;
}
