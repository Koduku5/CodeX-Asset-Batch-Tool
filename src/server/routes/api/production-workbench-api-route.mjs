import { readProductionWorkbench } from '../../production-workbench-service.mjs';

export async function handleProductionWorkbenchApiRoute({ request, response, pathname, services, context }) {
  const match = pathname.match(/^\/api\/projects\/([^/]+)\/production-workbench$/u);
  if (!match) return false;
  const { requireMethod, requireEmptyBody, sendJson, serviceHttpError } = context;
  requireMethod(request, 'GET');
  await requireEmptyBody(request);
  await services.ensureReady();
  try {
    const project = await services.softwareWorkspace.getProject(match[1]);
    sendJson(response, 200, { ok: true, data: await readProductionWorkbench(project,
      { workspaceRoot: services.softwareWorkspace.workspaceRoot }) });
  } catch (error) { throw serviceHttpError(error); }
  return true;
}
