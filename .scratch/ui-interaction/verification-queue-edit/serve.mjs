// Real review/content HTTP routes and stores. Prewritten demonstration prose, no model calls.
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { resolve, join } from 'node:path';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createWorkbenchFixture } from '../../../tests/fixtures/production-workbench.mjs';
import { readProductionWorkbench } from '../../../src/server/production-workbench-service.mjs';
import { initialProductionContent, noteBinding, writeProductionContent } from '../../../src/server/production-workbench-storage.mjs';
import { handleProductionWorkbenchApiRoute } from '../../../src/server/routes/api/production-workbench-api-route.mjs';
import * as http from '../../../src/server/server-http.mjs';

const root = resolve(import.meta.dirname, '../../..');
const temporaryRoot = await mkdtemp(join(tmpdir(), 'ka-queue-edit-'));
const fixture = await createWorkbenchFixture(temporaryRoot, { ambiguous: true });
await fixture.supervisor.startReview({ projectId: fixture.project.projectId });
const initial = await readProductionWorkbench(fixture.project);
const content = initialProductionContent(initial);
content.world = { genre: '悬疑', text: '隔离展示样例：校园中的身份线索由银线与出场事实核对。\n此处为预写世界观，可编辑保存；未调用模型。' };
for (const asset of initial.assets.filter((asset) => !asset.isReuse)) content.notes[asset.key] = {
  ...noteBinding(asset), text: `${asset.assetName}：隔离样例预写制作说明。\n保留剧本中的衣料、领口与身份线索。`, manual: true,
};
await writeProductionContent(fixture.project.projectRoot, content);
const requests = [];
const workspace = { ...fixture.workspace, getProject: (id) => fixture.workspace.getProject(id === 'review-fixture' ? fixture.project.projectId : id) };
const plugin = { name: 'queue-real-fixture', configureServer(server) { server.middlewares.use(async (request, response, next) => {
  const pathname = request.url?.split('?')[0];
  const send = (body, status = 200) => http.sendJson(response, status, body);
  try {
    if (pathname === '/fixture/info') return send({ temporaryRoot, projectRoot: fixture.project.projectRoot, workspaceRoot: fixture.workspace.workspaceRoot, projectId: fixture.project.projectId, contentSource: 'prewritten demonstration, no model calls' });
    if (pathname === '/fixture/state') return send({ data: await readProductionWorkbench(fixture.project), requests });
    if (!pathname?.startsWith('/api/')) return next();
    const context = { ...http, readJsonBody: async (request) => { const body = await http.readJsonBody(request); requests.push({ pathname, body }); return body; } };
    if (await handleProductionWorkbenchApiRoute({ request, response, pathname, context, services: { ensureReady: async () => {}, softwareWorkspace: workspace, screenplayPipelineSupervisor: fixture.supervisor, screenplayPipelineDeliveryService: {} } })) return;
    if (pathname.includes('/screenplay-pipeline/review') && request.method === 'POST') {
      const body = await context.readJsonBody(request);
      const input = { ...body, projectId: fixture.project.projectId };
      const result = pathname.endsWith('/command') ? await fixture.supervisor.applyReviewCommand(input) : pathname.endsWith('/undo') ? await fixture.supervisor.undoReview(input) : await fixture.supervisor.startReview(input);
      return send({ ok: true, ...result });
    }
    next();
  } catch (error) { send({ error: { message: error.message, code: error.code } }, error.statusCode || error.status || 400); }
}); } };
const port = Number(process.env.KA_QUEUE_EDIT_PORT || 4241);
const server = await createServer({ configFile: false, root, plugins: [plugin, react(), tailwindcss()], resolve: { alias: { '@': resolve(root, 'src/ui') } }, server: { host: '127.0.0.1', port, strictPort: true } });
await server.listen(); console.log(JSON.stringify({ url: `http://127.0.0.1:${port}/.scratch/ui-interaction/verification04/workbench.html`, temporaryRoot }));
