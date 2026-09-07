export async function handleAssetIdentityApiRoute({ request, response, pathname, services, context }) {
  const match = pathname.match(/^\/api\/projects\/([^/]+)\/asset-identities(?:\/(default-style))?$/u);
  if (!match) return false;
  const { requireMethod, readJsonBody, exactRequestKeys, sendJson, serviceHttpError, HttpError } = context;
  const [, projectId, operation] = match;
  requireMethod(request, operation ? 'PUT' : 'GET');
  await services.ensureReady();
  await services.projectIndex.resolveProject(projectId);
  const service = services.externalAssetRegistrationService;
  if (!service?.getIdentity || !service?.setDefaultStyle) throw new HttpError(503, 'ASSET_IDENTITY_UNAVAILABLE', '主体资料服务尚未启用');
  try {
    let data;
    if (operation) {
      const input = await readJsonBody(request);
      exactRequestKeys(input, ['entityId', 'galleryStyleId', 'expectedRevision']);
      if (!services.taskRunner?.withProjectIdle) throw new HttpError(503, 'PROJECT_EXECUTION_UNAVAILABLE', '项目执行协调器尚未启用');
      data = await services.taskRunner.withProjectIdle(projectId, () => service.setDefaultStyle({ ...input, projectId }));
    } else data = await service.getIdentity({ projectId });
    sendJson(response, 200, data);
  } catch (error) { throw serviceHttpError(error); }
  return true;
}
