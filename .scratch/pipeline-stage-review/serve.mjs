import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { resolve, join } from 'node:path';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { createWorkbenchFixture } from '../../tests/fixtures/production-workbench.mjs';
import { createExternalAssetRegistrationService } from '../../src/server/external-asset-registration-service.mjs';
import { handleProductionWorkbenchApiRoute } from '../../src/server/routes/api/production-workbench-api-route.mjs';
import { assertProductionPublicationReady } from '../../engine/scripts/lib/production-publication-guard.mjs';
import * as http from '../../src/server/server-http.mjs';

const root = resolve(import.meta.dirname, '../..');
const f = await createWorkbenchFixture(await mkdtemp(join(tmpdir(), 'ka-stage-review-')));
await createExternalAssetRegistrationService({ resolveProjectRoot: async () => f.project.projectRoot,
  materializeProjectRuntime: async () => {}, parseWorkbook: async () => ({ version: 1, source: 'external-workbook',
    filename: '人工资产表.xlsx', sha256: 'a'.repeat(64), registeredAt: new Date().toISOString(), assetCount: 2,
    assets: { 角色: [{ assetId: 'CHAR-001-EP1-S01', assetName: '林舟（常服）', productionNotes: '黑色立领常服，保持衣领和面料轮廓。', rowNumber: 2 },
      { assetId: 'CHAR-002-EP1-S01', assetName: '林舟（白色礼服）', productionNotes: '白色礼服，衬衫和领带完整呈现。', rowNumber: 3 }],
    生物: [], 群演: [], 场景: [], 道具: [] } }) }).registerWorkbook({ projectId: f.project.projectId, filename: '人工资产表.xlsx', stream: Readable.from([Buffer.from('fixture')]) });
const requests = [];
const plugin = { name: 'stage-review-fixture', configureServer(server) { server.middlewares.use(async (request, response, next) => {
  const pathname = request.url?.split('?')[0];
  try {
    if (pathname === '/fixture/info') return http.sendJson(response, 200, { projectId: f.project.projectId });
    if (pathname === '/fixture/requests') return http.sendJson(response, 200, requests);
    if (pathname === '/fixture/admission') {
      try { await assertProductionPublicationReady(f.project.projectRoot, { requireExternalReview: true }); return http.sendJson(response, 200, { allowed: true }); }
      catch (error) { return http.sendJson(response, 200, { allowed: false, code: error.code }); }
    }
    if (!pathname.startsWith('/api/')) return next();
    requests.push({ pathname, method: request.method });
    if (await handleProductionWorkbenchApiRoute({ request, response, pathname, context: http,
      services: { ensureReady: async () => {}, softwareWorkspace: f.workspace, screenplayPipelineSupervisor: f.supervisor, screenplayPipelineDeliveryService: {} } })) return;
    next();
  } catch (error) { http.sendJson(response, error.status ?? 500, { error: { code: error.code, message: error.message } }); }
}); } };
const server = await createServer({ configFile: false, root, plugins: [plugin, react(), tailwindcss()],
  resolve: { alias: { '@': resolve(root, 'src/ui') } }, server: { host: '127.0.0.1', port: 4251, strictPort: true } });
await server.listen();
console.log('Stage review preview: http://127.0.0.1:4251/.scratch/pipeline-stage-review/index.html');
