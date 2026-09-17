export async function handleGalleryGenerationConfigApiRoute({ request, response, pathname, services, context }) {
  const match = pathname.match(/^\/api\/projects\/([^/]+)\/generation-backend(?:\/(connect))?$/u);
  if (!match) return false;
  const { requireMethod, requireEmptyBody, readJsonBody, sendJson, HttpError } = context;
  await services.ensureReady();
  if (!services.galleryGenerationConfig) throw new HttpError(503, 'API_CONFIGURATION_UNAVAILABLE', '出图配置服务尚未启用');
  let data;
  if (match[2]) {
    requireMethod(request, 'POST');
    const input = await readJsonBody(request);
    data = await services.galleryGenerationConfig.connect({ ...input, projectId: match[1] });
  } else if (request.method === 'GET') {
    await requireEmptyBody(request); data = await services.galleryGenerationConfig.get({ projectId: match[1] });
  } else {
    requireMethod(request, 'PUT');
    data = await services.galleryGenerationConfig.put({ ...await readJsonBody(request), projectId: match[1] });
  }
  sendJson(response, 200, { ok: true, data });
  return true;
}
