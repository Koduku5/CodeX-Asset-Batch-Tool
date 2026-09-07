import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { resolve, join } from 'node:path';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createGalleryService } from '../../src/server/gallery-service.mjs';
import { createGalleryRevisionService } from '../../src/server/gallery-revision-service.mjs';
import { createGalleryRevisionSupervisor } from '../../src/server/gallery-revision-supervisor.mjs';
import { ensureCurrentProjectLayoutV4 } from '../../src/server/project-storage/current-project-layout.mjs';
import { writeCurrentFormalAssets } from '../../src/server/screenplay-pipeline/current-formal-assets.mjs';
import { createGalleryApiRouteHandler } from '../../src/server/routes/api/gallery-api-routes.mjs';
import { complete } from '../../tests/support/gallery-product-fixture.mjs';
import * as http from '../../src/server/server-http.mjs';
import { samples, importanceFixture, identityFixture } from './fixtures.mjs';

const base = resolve('.scratch/ui-showcase');
await mkdir(join(base, '.runtime'), { recursive: true });
const root = await mkdtemp(join(base, '.runtime', 'sample-'));
await ensureCurrentProjectLayoutV4(root);
const hash = (x) => createHash('sha256').update(x).digest('hex');
const bytes = await Promise.all(['black-coat.png', 'white-suit.png'].map((name) => readFile(join(base, 'images', name))));
const gallery = createGalleryService({ resolveProjectRoot: async () => root });
await writeCurrentFormalAssets(root, { expectedSha256: null, operationId: 'ui-demo', assets: samples.map((row, i) => ({
  assetId: row[0], assetName: row[1], category: row[2], productionNotes: row[6], scriptSetting: row[7], appearanceCount: row[8], sourceOrder: i + 1,
})) });
await writeFile(join(root, 'cache/screenplay/asset-identity-usage.json'), JSON.stringify({ version: 1,
  assets: samples.map((row, i) => ({ assetId: row[0], assetName: row[1], category: row[2], internalEntityId: i < 2 ? 'linzhou' : `entity-${i}`,
    internalAssetId: `visual-${i}`, entityName: i < 2 ? '林舟' : row[1].split('（')[0], isDefault: i !== 1,
    decision: 'new', reason: i < 2 ? '常服是日常基础形态' : '演示基础形态' })) }));
const ids = [];
for (let i = 0; i < 2; i++) {
  const sourcePath = `输出/资产图/角色/${samples[i][0]}.png`;
  await mkdir(join(root, '输出/资产图/角色'), { recursive: true });
  await writeFile(join(root, sourcePath), bytes[i]);
  const imageId = `img-${hash(`ui-demo-${i}`)}`;
  await gallery.registerReceipt({ projectId: 'p', receipt: { imageId, assetId: samples[i][0], assetName: samples[i][1],
    assetType: 'characters', sourcePath, backend: 'other', originKind: 'other',
    prompt: `演示制作要求：${samples[i][6]}`, promptSource: 'exact', inputFingerprint: hash(`demo-input-${i}`) } });
  ids.push(imageId);
}
const supervisor = createGalleryRevisionSupervisor({ resolveProjectRoot: async () => ({ rootPath: root }),
  scanProjects: async () => [{ rootPath: root, metadata: { projectId: 'p' } }] });
const revisions = createGalleryRevisionService({ galleryService: gallery, supervisor, resolveProjectRoot: async () => root,
  materializeProjectRuntime: async () => {}, preparePromptRedraw: async () => ({ submittedPrompt: '演示：保留身份，按人工要求调整画面', source: 'historical_prompt', diff: '演示重绘要求' }) });
const batch = await revisions.createBatch({ projectId: 'p', imageIds: [ids[1]], instruction: '演示返修：保持白色礼服，检查面孔和手部细节。' });
await complete({ root, gallery }, batch, bytes[1]);
await revisions.createBatch({ projectId: 'p', imageIds: [ids[0]], instruction: '演示待处理：保留左眉疤痕，调整衣领边缘。' });
let importance = importanceFixture();
let identity = identityFixture();
const handler = createGalleryApiRouteHandler(http);
const services = { galleryService: gallery, galleryRevisionService: revisions };
const server = await createServer({ configFile: false, appType: 'custom', root: resolve('src/ui'),
  cacheDir: join(base, '.runtime/vite'), plugins: [react(), tailwind()], resolve: { alias: { '@': resolve('src/ui') } },
  server: { host: '127.0.0.1', port: 4213, strictPort: true, fs: { allow: [process.cwd()] } } });
server.middlewares.use(async (req, res, next) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1:4213');
    if (url.pathname === '/demo/summary') return http.sendJson(res, 200, { samples, ids });
    if (url.pathname === '/demo/advance' && req.method === 'POST') {
      const batches = await revisions.listBatchStatuses({ projectId: 'p' });
      const queued = batches.batches.find((item) => item.counts?.pending > 0);
      if (!queued) return http.sendJson(res, 200, { message: '没有等待处理的返修；可以先创建一个批次。' });
      await complete({ root, gallery }, queued, bytes[0]);
      return http.sendJson(res, 200, { message: '演示结果已加入图片历史；未调用真实生成。' });
    }
    if (url.pathname.startsWith('/api/projects/p/asset-importance')) {
      if (req.method === 'POST') { importance.assets.at(-1).importance = { ...importance.assets.at(-1).importance,
        level: 'general', status: 'assessed', reason: '演示重试完成：白鸦传递线索，但不单独推动转折。' }; importance.failures = []; }
      return http.sendJson(res, 200, importance);
    }
    if (url.pathname.startsWith('/api/projects/p/asset-identities')) {
      if (req.method === 'PUT') { const body = await http.readJsonBody(req); const group = identity.groups.find((item) => item.entityId === body.entityId);
        if (!group?.styles.some((style) => style.galleryStyleId === body.galleryStyleId)) throw new Error('请选择已有造型');
        group.defaultStyleId = body.galleryStyleId; group.defaultReason = '人工选择（演示）'; identity.revision = `demo-${Date.now()}`; }
      return http.sendJson(res, 200, identity);
    }
    if (url.pathname.startsWith('/api/projects/')) return await handler(req, res, url.pathname, services);
    if (url.pathname === '/') {
      const entry = join(base, 'entry.tsx').replaceAll('\\', '/');
      res.setHeader('content-type', 'text/html; charset=utf-8');
      return res.end(await server.transformIndexHtml('/', `<html lang="zh"><head><title>KA 交互展示 · 演示数据</title><meta name="viewport" content="width=device-width, initial-scale=1"/></head><body><div id="root"></div><script type="module" src="/@fs/${entry}"></script></body></html>`));
    }
    next();
  } catch (error) { console.error(error.message); http.sendJson(res, error.status ?? 500, { error: { code: error.code ?? 'DEMO_ERROR', message: error.message } }); }
});
await server.listen();
console.log('交互展示：http://127.0.0.1:4213/ （隔离演示，不启动模型执行器）');
