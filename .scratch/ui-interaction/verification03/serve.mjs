import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { resolve } from 'node:path';
import { readProductionWorkbench } from '../../../src/server/production-workbench-service.mjs';
const root = resolve(import.meta.dirname, '../../..');
const evidence = (episodeIndex, text) => ({ episodeIndex, sceneIndex: episodeIndex, text, location: `第 ${episodeIndex} 集 · 室内` });
const base = { entityId: 'xiaoming', entityName: '小明', draftAssetId: null, category: 'characters', isReuse: false,
  scriptSetting: '小明身穿白色校服，左侧衣领缀有校徽。', productionNotes: '人物为青年男性。白色校服，黑色衣领线，左侧校徽保持清晰。\n完整展示面部、发型及衣领设计。',
  scriptEvidence: [evidence(1, '小明身穿白色校服，左侧衣领缀有校徽。')],
  occurrences: [evidence(1, '小明走入教室，放下书包。'), evidence(8, '小明带着信件回到教室。'), evidence(30, '小明再次站在教室门口，把钥匙交给老师。')],
  importance: { level: 'important', status: 'assessed', reason: '信件的交接连接了后续身份揭示。', focus: '校徽和衣领需要在不同集数保持一致。', stale: false },
  importanceEvidence: [evidence(8, '老师拆开小明带来的信件，确认了寄信人的身份。')], evidenceUnavailableReason: null };
const data = { schemaVersion: 1, projectId: 'layout', sourceKind: 'formal', revision: 'fixture', assets: [
  { ...base, key: 'a', assetId: 'CHAR-001-EP1-S02', assetName: '小明（校服）', sourceOrder: 1 },
  { ...base, key: 'b', assetId: 'CHAR-002-EP30-S01', assetName: '小明（礼服）', sourceOrder: 2, isReuse: true },
  { ...base, key: 'c', entityId: 'table', entityName: '书桌', assetId: 'EXT-TABLE', assetName: '书桌', category: 'props', sourceOrder: 3,
    scriptSetting: '', scriptEvidence: [], occurrences: [], importanceEvidence: [],
    importance: { level: null, status: 'unassessed', reason: '', focus: '', stale: false }, evidenceUnavailableReason: '此资产来自外部资产表，没有随表提供可定位的剧本证据。' }
], worldOverview: { text: '故事发生在近现代校园。\n学校保留着旧时代的书信与档案。', revision: 'fixture-world' } };
const fixture = { name: 'workbench-layout-fixture', configureServer(server) { server.middlewares.use(async (request, response, next) => {
  if (request.url !== '/api/projects/layout/production-workbench') return next();
  try {
    const live = process.env.KA_WORKBENCH_PROJECT_ROOT ? await readProductionWorkbench({ projectRoot: process.env.KA_WORKBENCH_PROJECT_ROOT, projectId: process.env.KA_WORKBENCH_PROJECT_ID }) : data;
    response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ ok: true, data: live }));
  } catch (error) { response.statusCode = 500; response.end(JSON.stringify({ error: { message: error.message } })); }
}); } };
const server = await createServer({ configFile: false, root, plugins: [fixture, react(), tailwindcss()], resolve: { alias: { '@': resolve(root, 'src/ui') } }, server: { host: '127.0.0.1', port: 4233, strictPort: true } });
await server.listen();
console.log('http://127.0.0.1:4233/.scratch/ui-interaction/verification03/workbench.html');
