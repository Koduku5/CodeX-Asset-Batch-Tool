// DTO simulation only, for UI contract checks before the actual production service integration.
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { resolve } from 'node:path';
const root = resolve(import.meta.dirname, '../../..');
const make = (external = false) => {
  const row = (key, assetName, isReuse = false) => ({ key, draftAssetId: key, assetId: null, entityId: key === 'reuse' ? 'wang' : 'ming', entityName: key === 'reuse' ? '老王' : '小明', assetName, category: 'characters', sourceOrder: key === 'a' ? 1 : 2, isReuse,
    scriptSetting: `${assetName}的已保存剧本设定。`, productionNotes: isReuse ? '来源季说明：灰色常服完整原文。' : external ? `外部表原有说明：${assetName}。` : '',
    occurrences: [{ text: `${assetName}在第一集出场。`, episodeIndex: 1 }], scriptEvidence: [], importance: { level: 'important', status: 'assessed', reason: '参与关键交接。', focus: '衣领保持一致。', stale: false }, importanceEvidence: [], evidenceUnavailableReason: null, candidateIds: [key], candidates: [], identity: { identityCandidateId: key, entityId: '', visualId: '', visualVersion: 0, decision: isReuse ? 'reuse' : 'new' } });
  return { schemaVersion: 1, projectId: external ? 'external' : 'screenplay', sourceKind: external ? 'external' : 'draft', revision: 'r1', assets: [row('a', '小明（校服）'), row('b', '小明（礼服）'), row('reuse', '老王（灰色常服）', true)], worldOverview: null,
    review: { canEdit: true, canInitialize: false, canUndo: false, cases: [], sourceRevision: { revisionId: 'review-1', draftHash: 'hash-1' }, entityTargets: [] },
    production: { phase: external ? 'editing' : 'review', revision: 'production-1', canGenerate: !external, canRetry: false, blockedReason: null, progress: { total: 3, completed: external ? 3 : 0, failed: 0 }, error: null,
      world: { state: external ? 'ready' : 'missing', text: external ? '外部项目已有世界观。' : '', genre: external ? '近代' : '', canEdit: external, error: null },
      assetsByKey: { a: { state: external ? 'ready' : 'missing', canEdit: external, error: null }, b: { state: external ? 'ready' : 'missing', canEdit: external, error: null }, reuse: { state: 'ready', canEdit: false, error: null } } } };
};
const projects = { screenplay: make(), external: make(true) }, requests = [], histories = {};
let sequence = 1, generations = 0;
const bump = (data) => { data.production.revision = `production-${++sequence}`; data.revision = `r${sequence}`; };
const fixture = { name: 'production-content-dto-fixture', configureServer(server) { server.middlewares.use(async (request, response, next) => {
  const path = request.url?.split('?')[0];
  if (!path?.startsWith('/api/projects/') && !path?.startsWith('/fixture/')) return next();
  const send = (value, status = 200) => { response.statusCode = status; response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(value)); };
  try {
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (path === '/fixture/state') return send({ requests, projects, generations });
    if (path === '/fixture/complete') {
      const data = projects.screenplay;
      if (generations === 1) {
        data.production.world = { state: 'ready', text: '完整世界观第一段。\n世界观末段。', genre: '校园', canEdit: true, error: null };
        data.assets[0].productionNotes = '校服制作说明第一段。\n完整制作说明末段。';
        data.production.assetsByKey.a = { state: 'ready', canEdit: true, error: null };
        data.production.assetsByKey.b = { state: 'failed', canEdit: true, error: '模拟生成失败，可重试。' };
        data.production.progress = { total: 3, completed: 2, failed: 1 }; data.production.canRetry = true;
      } else {
        data.assets.find((asset) => asset.key === 'b').productionNotes = '礼服说明补充成功。';
        data.production.assetsByKey.b = { state: 'ready', canEdit: true, error: null };
        data.production.progress = { total: 3, completed: 3, failed: 0 }; data.production.canRetry = false;
      }
      data.production.phase = 'editing'; bump(data); return send({ ok: true });
    }
    const match = path.match(/^\/api\/projects\/(screenplay|external)\/(.*)$/u); if (!match) return next();
    const [, id, action] = match; const data = projects[id];
    if (request.method === 'GET' && action === 'production-workbench') return send({ ok: true, data });
    requests.push({ projectId: id, method: request.method, action, body });
    if (action.startsWith('production-workbench/production/')) {
      if (body.expectedRevision !== data.production.revision) return send({ error: { message: '制作内容版本冲突，请核对最新资料。' } }, 409);
      if (action.endsWith('/generate')) {
        if (!data.production.canGenerate && !data.production.canRetry) return send({ error: { message: '当前不允许生成。' } }, 409);
        generations++; data.production.phase = 'generating'; data.production.canGenerate = false; data.production.canRetry = false;
        if (data.production.world.state === 'missing') data.production.world.state = 'generating';
        for (const item of Object.values(data.production.assetsByKey)) if (['missing', 'failed', 'stale'].includes(item.state)) { item.state = 'generating'; item.canEdit = false; item.error = null; }
        bump(data); return send({ ok: true, data }, 202);
      }
      if (action.endsWith('/world')) Object.assign(data.production.world, { text: body.text, genre: body.genre, state: 'ready' });
      else if (action.endsWith('/asset')) {
        if (!data.production.assetsByKey[body.assetKey]?.canEdit) return send({ error: { message: '来源说明只读。' } }, 403);
        data.assets.find((asset) => asset.key === body.assetKey).productionNotes = body.text;
        data.production.assetsByKey[body.assetKey].state = 'ready';
      }
      bump(data); return send({ ok: true, data });
    }
    if (action === 'screenplay-pipeline/review/command' && body.command.type === 'merge_duplicate') {
      histories[id] = structuredClone(data); const { draftAssetIds, keepDraftAssetId } = body.command;
      data.assets = data.assets.filter((asset) => !draftAssetIds.includes(asset.draftAssetId) || asset.draftAssetId === keepDraftAssetId);
      for (const key of Object.keys(data.production.assetsByKey)) if (!data.assets.some((asset) => asset.key === key)) delete data.production.assetsByKey[key];
      data.review.canUndo = true; data.review.sourceRevision = { revisionId: `review-${++sequence}`, draftHash: `hash-${sequence}` }; bump(data); return send({ ok: true });
    }
    return send({ error: { message: '该模拟夹具不支持此操作。' } }, 400);
  } catch (error) { send({ error: { message: error.message } }, 500); }
}); } };
const server = await createServer({ configFile: false, root, plugins: [fixture, react(), tailwindcss()], resolve: { alias: { '@': resolve(root, 'src/ui') } }, server: { host: '127.0.0.1', port: 4236, strictPort: true } });
await server.listen(); console.log('http://127.0.0.1:4236/.scratch/ui-interaction/verification05/workbench.html');
