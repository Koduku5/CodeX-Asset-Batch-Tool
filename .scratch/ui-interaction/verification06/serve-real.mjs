// Actual publication HTTP route, temporary projects, actual XLSX output; no model or image requests.
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { resolve, join } from 'node:path';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { createWorkbenchFixture } from '../../../tests/fixtures/production-workbench.mjs';
import { readProductionWorkbench } from '../../../src/server/production-workbench-service.mjs';
import { initialProductionContent, noteBinding, writeProductionContent } from '../../../src/server/production-workbench-storage.mjs';
import { createProductionWorkbenchOperations } from '../../../src/server/production-workbench-operations.mjs';
import { handleProductionWorkbenchApiRoute } from '../../../src/server/routes/api/production-workbench-api-route.mjs';
import { readCurrentFormalAssets } from '../../../src/server/screenplay-pipeline/current-formal-assets.mjs';
import { loadArtifactTool } from '../../../engine/scripts/lib/load_artifact_tool.mjs';
import * as http from '../../../src/server/server-http.mjs';

const root = resolve(import.meta.dirname, '../../..');
const temporaryRoot = await mkdtemp(join(tmpdir(), 'ka-lock-ui06-'));
const fixtures = {}, requests = [];
for (const name of ['normal', 'retry']) {
  const f = await createWorkbenchFixture(join(temporaryRoot, name));
  await f.supervisor.startReview({ projectId: f.project.projectId });
  const data = await readProductionWorkbench(f.project);
  const content = initialProductionContent(data);
  content.world = { genre: '悬疑', text: '最终核对世界观：银线用于确认身份。\n完整世界观末段。' };
  for (const asset of data.assets.filter((a) => !a.isReuse)) content.notes[asset.key] = { ...noteBinding(asset), text: `${asset.assetName}：核对后完整说明。\n制作说明末段。`, manual: true };
  await writeProductionContent(f.project.projectRoot, content);
  if (name === 'retry') {
    const before = await readProductionWorkbench(f.project);
    f.failedAttempt = { projectId: f.project.projectId, expectedRevision: before.production.revision, operationId: 'interrupted-real-lock' };
    const operations = createProductionWorkbenchOperations({ workspace: f.workspace, supervisor: f.supervisor, delivery: {}, publicationOptions: { maybeFault(point) { if (point === 'after_workbook_rendered') throw new Error('隔离故障：Excel 已渲染，提交前中断。'); } } });
    try { await operations.lock(f.failedAttempt); } catch (error) { f.failure = error.message; }
  }
  fixtures[name] = f;
}
const plugin = { name: 'lock-real-fixture', configureServer(server) { server.middlewares.use(async (request, response, next) => {
  const pathname = request.url?.split('?')[0];
  const send = (body, status = 200) => http.sendJson(response, status, body);
  try {
    if (pathname === '/fixture/info') return send({ temporaryRoot, projects: Object.fromEntries(Object.entries(fixtures).map(([name, f]) => [name, { projectId: name, failedAttempt: f.failedAttempt }])) });
    const query = new URL(request.url, 'http://127.0.0.1').searchParams;
    const name = pathname.startsWith('/fixture/') ? query.get('name') || 'normal' : Object.keys(fixtures).find((name) => pathname.includes(`/projects/${name}/`));
    const f = fixtures[name];
    if (!f) return next();
    if (pathname === '/fixture/state') return send({ data: await readProductionWorkbench(f.project), calls: f.calls, requests, formal: await readCurrentFormalAssets(f.project.projectRoot) });
    if (pathname === '/fixture/workbook') {
      const data = await readProductionWorkbench(f.project), result = data.production.lock.result;
      if (!result) return send({ error: 'not published' }, 409);
      const { FileBlob, SpreadsheetFile } = await loadArtifactTool();
      const workbook = await SpreadsheetFile.importXlsx(await FileBlob.load(result.workbookPath));
      return send({ rows: workbook.worksheets.getItem('角色').getUsedRange(true).values.slice(1), world: workbook.worksheets.getItem('剧本解析').getRange('B3').values[0][0], sha256: createHash('sha256').update(await readFile(result.workbookPath)).digest('hex') });
    }
    if (!pathname.startsWith('/api/')) return next();
    if (pathname.endsWith('/screenplay-pipeline') && request.method === 'GET') return send({ ok: true, data: { ...await f.supervisor.getStatus({ projectId: f.project.projectId }), projectId: name } });
    const context = { ...http, readJsonBody: async (request) => { const body = await http.readJsonBody(request); requests.push({ projectId: name, pathname, body }); return body; } };
    const workspace = { ...f.workspace, getProject: (id) => f.workspace.getProject(id === name ? f.project.projectId : id) };
    if (await handleProductionWorkbenchApiRoute({ request, response, pathname, context, services: { ensureReady: async () => {}, softwareWorkspace: workspace, screenplayPipelineSupervisor: f.supervisor, screenplayPipelineDeliveryService: {} } })) return;
    next();
  } catch (error) { send({ error: { message: error.message, code: error.code } }, error.statusCode || error.status || 500); }
}); } };
const server = await createServer({ configFile: false, root, plugins: [plugin, react(), tailwindcss()], resolve: { alias: { '@': resolve(root, 'src/ui') } }, server: { host: '127.0.0.1', port: 4239, strictPort: true } });
await server.listen(); console.log(JSON.stringify({ temporaryRoot, projects: Object.fromEntries(Object.entries(fixtures).map(([name, f]) => [name, f.project.projectId])) }));
