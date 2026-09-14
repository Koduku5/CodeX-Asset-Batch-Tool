import { join } from 'node:path';
import { createWorkbenchFixture } from '../../tests/fixtures/production-workbench.mjs';
import { readProductionWorkbench } from '../../src/server/production-workbench-service.mjs';
import { initialProductionContent, noteBinding, writeProductionContent } from '../../src/server/production-workbench-storage.mjs';
import { handleProductionWorkbenchApiRoute } from '../../src/server/routes/api/production-workbench-api-route.mjs';
import { createGalleryApiRouteHandler } from '../../src/server/routes/api/gallery-api-routes.mjs';
import * as http from '../../src/server/server-http.mjs';
import { createDemoGallery } from './gallery-fixture.mjs';

export async function createDemoRoutes(repositoryRoot, root) {
  const galleryServices = await createDemoGallery(repositoryRoot, join(root, 'gallery'));
  const galleryHandler = createGalleryApiRouteHandler(http);
  let workbenchFixture;
  const loadWorkbenchFixture = async () => {
    if (workbenchFixture) return workbenchFixture;
    const fixture = await createWorkbenchFixture(join(root, 'review'), { ambiguous: true });
    const initial = await readProductionWorkbench(fixture.project);
    const content = initialProductionContent(initial);
    content.world = { genre: '悬疑', text: '示例世界观：校园中的身份线索由密函、银线与各集出场事实核对。\n黑帽男子与小明的身份尚待人工确认。此处为预写示例，可编辑保存。' };
    for (const asset of initial.assets.filter((asset) => !asset.isReuse)) content.notes[asset.key] = {
      ...noteBinding(asset), text: `${asset.assetName}：保留剧本中的衣料、领口与身份线索。银线应清楚、连续，便于与出场事实核对。\n预写演示制作说明，可修改。`, manual: true,
    };
    await writeProductionContent(fixture.project.projectRoot, content);
    const workspace = { ...fixture.workspace, getProject: async (id) => {
      if (id !== 'review-fixture' && id !== fixture.project.projectId) throw new http.HttpError(404, 'NOT_FOUND', '演示项目不存在');
      return fixture.project;
    } };
    workbenchFixture = { fixture, workspace };
    return workbenchFixture;
  };
  return async (request, response, url) => {
    const pathname = url.pathname.slice('/__demo'.length);
    // Route parsers may inspect request.url; only this demo request is rebased.
    request.url = `${pathname}${url.search}`;
    if (pathname === '/api/demo/info') return http.sendJson(response, 200, {
      isolated: true, modelCalls: 0, contentSource: 'prewritten fixtures',
      workbench: 'review-fixture', gallery: 'p',
    });
    if (pathname.includes('/production/generate')) throw new http.HttpError(409, 'DEMO_PREWRITTEN', '演示已提供预写世界观与制作说明，不启动模型。可直接编辑、核对。');
    if (pathname.startsWith('/api/projects/review-fixture/')) {
      const { fixture, workspace } = await loadWorkbenchFixture();
      if (await handleProductionWorkbenchApiRoute({ request, response, pathname, context: http, services: {
        ensureReady: async () => {}, softwareWorkspace: workspace,
        screenplayPipelineSupervisor: fixture.supervisor, screenplayPipelineDeliveryService: {},
      } })) return;
      if (pathname.match(/^\/api\/projects\/review-fixture\/screenplay-pipeline\/review(?:\/(command|undo))?$/u)) {
        http.requireMethod(request, 'POST');
        const input = { ...await http.readJsonBody(request), projectId: fixture.project.projectId };
        const result = pathname.endsWith('/command') ? await fixture.supervisor.applyReviewCommand(input)
          : pathname.endsWith('/undo') ? await fixture.supervisor.undoReview(input) : await fixture.supervisor.startReview(input);
        return http.sendJson(response, 200, { ok: true, ...result });
      }
    }
    if (pathname.startsWith('/api/projects/p/gallery')) return galleryHandler(request, response, pathname, galleryServices);
    throw new http.HttpError(404, 'DEMO_ROUTE_UNAVAILABLE', '该功能未接入隔离演示；正式工作台不受影响。');
  };
}
