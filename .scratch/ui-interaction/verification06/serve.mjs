// UI state and transport failure simulation; no publication or Excel claim.
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { resolve } from 'node:path';
const root = resolve(import.meta.dirname, '../../..');
const data = { schemaVersion: 1, projectId: 'fixture', sourceKind: 'draft', revision: 'draft-1',
  assets: [{ key: 'a', draftAssetId: 'a', assetId: null, entityId: 'ming', entityName: '小明', assetName: '小明（校服）', category: 'characters', sourceOrder: 1, isReuse: false,
    scriptSetting: '小明穿校服。', productionNotes: '已保存的完整校服说明。', occurrences: [], scriptEvidence: [], importance: { level: null, status: 'unassessed', reason: '', focus: '', stale: false }, importanceEvidence: [], evidenceUnavailableReason: null }],
  worldOverview: null, review: { canEdit: false, canInitialize: false, canUndo: false, cases: [], sourceRevision: null, entityTargets: [] },
  production: { phase: 'editing', revision: 'p1', canGenerate: false, canRetry: false, blockedReason: null, progress: { total: 2, completed: 2, failed: 0 }, error: null,
    world: { state: 'ready', text: '完整世界观。', genre: '校园', canEdit: true, error: null }, assetsByKey: { a: { state: 'ready', canEdit: true, error: null } },
    lock: { state: 'idle', canLock: true, blockedReason: null, error: null, operationId: null, result: null } } };
const requests = []; let fail = true;
const plugin = { name: 'lock-dto-fixture', configureServer(server) { server.middlewares.use(async (request, response, next) => {
  const path = request.url?.split('?')[0];
  if (!path?.startsWith('/api/') && !path?.startsWith('/fixture/')) return next();
  const send = (body, status = 200) => { response.statusCode = status; response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(body)); };
  const chunks = []; for await (const chunk of request) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  if (path === '/fixture/state') return send({ data, requests });
  if (request.method === 'GET') return send({ ok: true, data });
  requests.push({ path, method: request.method, body });
  if (path.endsWith('/asset')) { data.assets[0].productionNotes = body.text; data.production.revision = 'p2'; return send({ ok: true, data }); }
  if (path.endsWith('/lock')) {
    if (fail) { fail = false; Object.assign(data.production.lock, { state: 'failed', operationId: body.operationId, retryExpectedRevision: body.expectedRevision, error: '模拟 Excel 写入失败，保留制作资料。' }); data.production.revision = 'failed-p3'; return send({ error: { message: data.production.lock.error } }, 500); }
    Object.assign(data.production.lock, { state: 'published', canLock: false, error: null, operationId: body.operationId,
      result: { workbookPath: '/fixture/assets.xlsx', assetCount: 1, formalAssetsSha256: 'formal-sha', workbookSha256: 'excel-sha' } });
    data.production.revision = 'published-p3'; return send({ ok: true, data });
  }
  send({ error: { message: 'unsupported fixture operation' } }, 400);
}); } };
const server = await createServer({ configFile: false, root, plugins: [plugin, react(), tailwindcss()], resolve: { alias: { '@': resolve(root, 'src/ui') } }, server: { host: '127.0.0.1', port: 4238, strictPort: true } });
await server.listen(); console.log('http://127.0.0.1:4238/.scratch/ui-interaction/verification06/workbench.html');
