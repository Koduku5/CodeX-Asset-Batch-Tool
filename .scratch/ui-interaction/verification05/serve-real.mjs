// Real HTTP route, stores and lifecycle; only model output uses deterministic fixtures.
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { resolve, join } from 'node:path';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createWorkbenchFixture } from '../../../tests/fixtures/production-workbench.mjs';
import { createScreenplayPipelineDeliveryService } from '../../../src/server/screenplay-pipeline-delivery-service.mjs';
import { handleProductionWorkbenchApiRoute } from '../../../src/server/routes/api/production-workbench-api-route.mjs';
import { readProductionWorkbench } from '../../../src/server/production-workbench-service.mjs';
import { IdentitySealStore } from '../../../src/server/screenplay-pipeline/identity-seal-store.mjs';
import { readCurrentFormalAssets } from '../../../src/server/screenplay-pipeline/current-formal-assets.mjs';
import * as context from '../../../src/server/server-http.mjs';

const root = resolve(import.meta.dirname, '../../..');
const temporaryRoot = await mkdtemp(join(tmpdir(), 'ka-production-ui05-'));
const f = await createWorkbenchFixture(temporaryRoot);
const noteCalls = [], requests = [];
let release;
let gate = new Promise((resolve) => { release = resolve; });
const delivery = createScreenplayPipelineDeliveryService({ workspace: f.workspace, supervisor: f.supervisor,
  withWorkbookRepairAdmission: async (_id, action) => action(), readPrompt: async () => 'fixture',
  runProductionNoteTurn: async (invocation) => {
    noteCalls.push(invocation.input);
    await gate;
    await invocation.recordInvocationIdentity({ threadId: `note-${noteCalls.length}`, turnId: `turn-${noteCalls.length}` });
    return { toolCalls: [], output: { productionNotes: `${invocation.input.assetName}：完整制作说明。\n末段保留袖口与衣料要求。` } };
  } });
const services = { ensureReady: async () => {}, softwareWorkspace: f.workspace,
  screenplayPipelineSupervisor: f.supervisor, screenplayPipelineDeliveryService: delivery };
const plugin = { name: 'production-real-fixture', configureServer(server) {
  server.middlewares.use(async (request, response, next) => {
    const pathname = request.url?.split('?')[0];
    const json = (data, status = 200) => context.sendJson(response, status, data);
    try {
      if (pathname === '/fixture/info') return json({ projectId: f.project.projectId, temporaryRoot });
      if (pathname === '/fixture/release' && request.method === 'POST') { release(); return json({ ok: true }); }
      if (pathname === '/fixture/state') return json({ data: await readProductionWorkbench(f.project), calls: f.calls,
        noteCalls, requests, seal: await new IdentitySealStore(f.project.projectRoot).readCurrent(),
        formal: await readCurrentFormalAssets(f.project.projectRoot) });
      if (!pathname?.startsWith('/api/')) return next();
      requests.push({ method: request.method, pathname });
      if (await handleProductionWorkbenchApiRoute({ request, response, pathname, services, context })) return;
      if (pathname.includes('/screenplay-pipeline/review') && request.method === 'POST') {
        const body = await context.readJsonBody(request);
        const input = { ...body, projectId: f.project.projectId };
        const result = pathname.endsWith('/command') ? await f.supervisor.applyReviewCommand(input)
          : pathname.endsWith('/undo') ? await f.supervisor.undoReview(input) : await f.supervisor.startReview(input);
        return json({ ok: true, ...result });
      }
      next();
    } catch (error) { json({ error: { message: error.message, code: error.code } }, error.statusCode || error.status || 400); }
  });
} };
const server = await createServer({ configFile: false, root, plugins: [plugin, react(), tailwindcss()],
  resolve: { alias: { '@': resolve(root, 'src/ui') } }, server: { host: '127.0.0.1', port: 4237, strictPort: true } });
await server.listen();
console.log(JSON.stringify({ url: `http://127.0.0.1:4237/.scratch/ui-interaction/verification05/workbench.html?projectId=${f.project.projectId}`, temporaryRoot }));
