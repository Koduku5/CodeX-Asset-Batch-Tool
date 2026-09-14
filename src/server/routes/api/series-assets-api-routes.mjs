import { SeriesAssetLibrary } from '../../series-assets.mjs';
import { prepareSeasonMigration } from '../../season-migration.mjs';

export const handleSeriesAssetsApiRoute = async ({ request, response, pathname, services, context, withProjectIdle }) => {
  const { HttpError, requireMethod, readJsonBody, exactRequestKeys, serviceHttpError, sendJson } = context;
  const galleryHeadMatch = pathname.match(/^\/api\/projects\/([^/]+)\/series-assets\/gallery\/head$/u);
  if (galleryHeadMatch) {
    requireMethod(request, 'GET');
    await services.ensureReady();
    const gallery = services.seriesProductionService?.gallery;
    if (!gallery) throw new HttpError(503, 'SERIES_UNAVAILABLE', '系列图库服务未启用');
    try { sendJson(response, 200, { ok: true, data: await gallery.head(galleryHeadMatch[1]) }); }
    catch (error) { throw serviceHttpError(error); }
    return true;
  }
  const galleryMatch = pathname.match(/^\/api\/projects\/([^/]+)\/series-assets\/gallery$/u);
  if (galleryMatch) {
    requireMethod(request, 'GET', 'PUT');
    await services.ensureReady();
    const gallery = services.seriesProductionService?.gallery;
    if (!gallery) throw new HttpError(503, 'SERIES_UNAVAILABLE', '系列图库服务未启用');
    try {
      const input = request.method === 'PUT' ? exactRequestKeys(await readJsonBody(request),
        ['action', 'galleryStyleId', 'expectedSourceImageId'], '接入系列造型') : null;
      const data = input ? await gallery.take(galleryMatch[1], input) : await gallery.list(galleryMatch[1]);
      sendJson(response, 200, { ok: true, data });
    } catch (error) { throw serviceHttpError(error); }
    return true;
  }
  const seriesProductionMatch = pathname.match(/^\/api\/projects\/([^/]+)\/series-assets\/(production|review)$/u);
  if (seriesProductionMatch) {
    requireMethod(request, 'GET', 'PUT');
    await services.ensureReady();
    const [, projectId, resource] = seriesProductionMatch;
    if (!services.seriesProductionService) throw new HttpError(503, 'SERIES_UNAVAILABLE', '跨季生产服务未启用');
    try {
      const input = request.method === 'PUT' ? await readJsonBody(request) : null;
      const data = resource === 'review' ? await services.seriesProductionService.review(projectId, input)
        : await services.seriesProductionService.sync(projectId, input ? { acceptAssetId: input.assetId } : {});
      sendJson(response, 200, { ok: true, data });
    } catch (error) { throw serviceHttpError(error); }
    return true;
  }
  const seriesImageMatch = pathname.match(/^\/api\/projects\/([^/]+)\/series-assets\/images\/(image-[a-f0-9]{64})\/content$/u);
  if (seriesImageMatch) {
    requireMethod(request, 'GET', 'HEAD');
    await services.ensureReady();
    const project = await services.softwareWorkspace.getProject(seriesImageMatch[1]);
    if (!project.seriesAssets?.enabled) throw new HttpError(409, 'SERIES_DISABLED', '当前项目未开启跨季管理');
    let bytes;
    try { bytes = await new SeriesAssetLibrary(services.softwareWorkspace.workspaceRoot).readImage(project.seriesAssets.seriesId, seriesImageMatch[2]); }
    catch (error) { throw serviceHttpError(error); }
    response.writeHead(200, { 'content-type': 'image/png', 'content-length': bytes.length,
      'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    response.end(request.method === 'HEAD' ? undefined : bytes);
    return true;
  }
  const seriesMatch = pathname.match(/^\/api\/projects\/([^/]+)\/series-assets(?:\/(catalog|usage|images))?$/u);
  if (seriesMatch) {
    const [, projectId, resource] = seriesMatch;
    if (!services.softwareWorkspace) throw new HttpError(503, 'WORKSPACE_UNAVAILABLE', '项目服务未启用');
    await services.ensureReady();
    const workspace = services.softwareWorkspace;
    let data;
    try {
      const project = await workspace.getProject(projectId);
      const library = new SeriesAssetLibrary(workspace.workspaceRoot);
      if (resource === 'catalog') {
        requireMethod(request, 'GET', 'POST');
        if (request.method === 'GET') data = await library.list();
        else {
          const input = exactRequestKeys(await readJsonBody(request), ['name'], '新建系列');
          data = await library.create(input.name);
        }
      } else if (resource === 'images') {
        requireMethod(request, 'POST', 'PUT');
        if (!project.seriesAssets?.enabled) throw new HttpError(409, 'SERIES_DISABLED', '当前项目未开启跨季管理');
        if (!services.referenceStore || !services.taskRunner?.withProjectIdle) throw new HttpError(503, 'PROJECT_EXECUTION_UNAVAILABLE', '图片或项目空闲协调器未启用');
        const input = exactRequestKeys(await readJsonBody(request), request.method === 'PUT'
          ? ['assetId', 'sealId', 'imageId', 'styleId'] : ['assetId', 'sealId', 'referenceId'], '登记系列图片');
        data = await withProjectIdle(projectId, async () => {
          const freshProject = await workspace.getProject(projectId);
          if (!freshProject.seriesAssets?.enabled || freshProject.seriesAssets.seriesId !== project.seriesAssets.seriesId) throw new HttpError(409, 'SERIES_SETTINGS_CHANGED', '跨季设置已改变，请刷新');
          if (request.method === 'PUT') return library.pinImage({ seriesId: project.seriesAssets.seriesId, projectId, ...input });
          const current = await library.read(project.seriesAssets.seriesId);
          const usage = current.seasons.find((season) => season.projectId === projectId && season.sealId === input.sealId)
            ?.assets.find((asset) => asset.assetId === input.assetId);
          if (!usage) throw new HttpError(404, 'SERIES_ASSET_NOT_FOUND', '本季尚未确认该视觉引用');
          const reference = await services.referenceStore.readImage({ projectId, referenceId: input.referenceId });
          const category = current.entities.find((entity) => entity.entityId === usage.entityId)?.category;
          const sheet = { characters: '角色', extras: '群演', creatures: '生物', scenes: '场景', props: '道具' }[category];
          if (reference.entry.sheetName !== sheet) throw new HttpError(409, 'SERIES_IMAGE_INVALID', '参考图类别与视觉资产不一致');
          return library.addImage({ seriesId: project.seriesAssets.seriesId, ...usage,
            sealId: input.sealId, projectId, bytes: reference.bytes, styleId: reference.entry.styleId });
        });
      } else if (resource === 'usage') {
        requireMethod(request, 'GET');
        data = [];
        if (project.seriesAssets?.enabled) {
          const current = await library.read(project.seriesAssets.seriesId);
          data = current.seasons.filter((season) => season.projectId === projectId).map((season) => ({ ...season,
            assets: season.assets.map((asset) => {
              const visual = current.visuals.find((item) => item.visualId === asset.visualId && item.version === asset.visualVersion);
              const entity = current.entities.find((item) => item.entityId === asset.entityId);
              return { ...asset, name: visual?.name, category: entity?.category, availableImages: visual?.images ?? [] };
            }) }));
        }
      } else {
        requireMethod(request, 'GET', 'PUT');
        if (request.method === 'GET') data = project.seriesAssets;
        else {
          if (!services.taskRunner?.withProjectIdle) throw new HttpError(503, 'PROJECT_EXECUTION_UNAVAILABLE', '项目空闲协调器未启用');
          const input = await readJsonBody(request);
          const migrationPlan = input.enabled && !project.seriesAssets?.enabled
            ? await prepareSeasonMigration(project, input.seasonNumber) : undefined;
          data = (await withProjectIdle(projectId, () => workspace.configureSeriesAssets(projectId, input,
            { migrationPlan, ownsExecutionLease: true }))).seriesAssets;
        }
      }
    } catch (error) { throw serviceHttpError(error); }
    sendJson(response, 200, { ok: true, data });
    return true;
  }
  return false;
};
