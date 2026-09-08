import { readProductionWorkbench } from '../../production-workbench-service.mjs';
import { createProductionWorkbenchOperations } from '../../production-workbench-operations.mjs';

export async function handleProductionWorkbenchApiRoute({ request, response, pathname, services, context }) {
  const match = pathname.match(/^\/api\/projects\/([^/]+)\/production-workbench(?:\/production\/(generate|world|asset|lock))?$/u);
  if (!match) return false;
  const { requireMethod, requireEmptyBody, sendJson, serviceHttpError, readJsonBody, exactRequestKeys } = context;
  const action = match[2];
  requireMethod(request, !action ? 'GET' : ['generate', 'lock'].includes(action) ? 'POST' : 'PUT');
  if (!action) await requireEmptyBody(request);
  await services.ensureReady();
  try {
    const project = await services.softwareWorkspace.getProject(match[1]);
    if (action) {
      const keys = ['expectedRevision', 'operationId', ...(action === 'world' ? ['genre', 'text']
        : action === 'asset' ? ['assetKey', 'text'] : [])];
      const input = exactRequestKeys(await readJsonBody(request), keys, '制作内容请求');
      const operations = createProductionWorkbenchOperations({ workspace: services.softwareWorkspace,
        supervisor: services.screenplayPipelineSupervisor, delivery: services.screenplayPipelineDeliveryService });
      const result = await operations[action === 'world' ? 'saveWorld' : action === 'asset' ? 'saveAsset' : action]({
        projectId: project.projectId, ...input });
      sendJson(response, action === 'generate' ? 202 : 200, { ok: true, data: result });
      return true;
    }
    sendJson(response, 200, { ok: true, data: await readProductionWorkbench(project,
      { workspaceRoot: services.softwareWorkspace.workspaceRoot }) });
  } catch (error) { throw serviceHttpError(error); }
  return true;
}
