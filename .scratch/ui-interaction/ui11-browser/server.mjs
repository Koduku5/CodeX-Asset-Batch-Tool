import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { resolve, join } from 'node:path';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fixture, complete, hash } from '../../../tests/support/gallery-product-fixture.mjs';
import { createGalleryService } from '../../../src/server/gallery-service.mjs';
import { createGalleryRevisionService } from '../../../src/server/gallery-revision-service.mjs';
import { createGalleryRevisionSupervisor } from '../../../src/server/gallery-revision-supervisor.mjs';
import { writeCurrentFormalAssets } from '../../../src/server/screenplay-pipeline/current-formal-assets.mjs';
import { createGalleryApiRouteHandler } from '../../../src/server/routes/api/gallery-api-routes.mjs';
import * as http from '../../../src/server/server-http.mjs';

// Isolated real services, existing sample PNGs. No model executor or user project.
const resumedRoot = process.argv[2];
const f = resumedRoot ? { root: resumedRoot, imageId: `img-${hash('source')}`, gallery: createGalleryService({ resolveProjectRoot: async () => resumedRoot }) } : await fixture({ after() {} });
const bytes = await readFile(resolve('.scratch/ui-showcase/images/black-coat.png'));
const supervisor = createGalleryRevisionSupervisor({ resolveProjectRoot: async () => ({ rootPath: f.root }), scanProjects: async () => [{ rootPath: f.root, metadata: { projectId: 'p' } }] });
const revisions = createGalleryRevisionService({ galleryService: f.gallery, supervisor, resolveProjectRoot: async () => f.root, materializeProjectRuntime: async () => {} });
if (!resumedRoot) {
await writeCurrentFormalAssets(f.root, { expectedSha256: null, operationId: 'ui11-demo', assets: [{
  assetId: 'CHAR-001-EP1', assetName: '小明（校服）', category: 'characters', productionNotes: '保持服装细节', scriptSetting: '校服少年', sourceOrder: 1, appearanceCount: 1
}] });
let source = f.imageId;
for (const id of ['1', '2']) {
  const batch = await revisions.createBatch({ projectId: 'p', imageIds: [source], instruction: '核对衣领', requestId: id.repeat(32) });
  await complete(f, batch, bytes);
  source = batch.imageIds[0];
}
const derived = await revisions.createDerivation({ projectId: 'p', imageIds: [f.imageId], presetId: 'character-turnaround', requestId: '3'.repeat(32) });
await complete(f, derived, bytes);
const revision = await revisions.createBatch({ projectId: 'p', imageIds: derived.imageIds, instruction: '补充图片修正', requestId: '4'.repeat(32) });
await complete(f, revision, bytes);
}
const handler = createGalleryApiRouteHandler(http);
const server = await createServer({ configFile: false, appType: 'custom', root: resolve('src/ui'),
  cacheDir: await mkdtemp(join(tmpdir(), 'ui11-vite-')), plugins: [react(), tailwind()], resolve: { alias: { '@': resolve('src/ui') } },
  server: { host: '127.0.0.1', port: 4231, strictPort: true, fs: { allow: [process.cwd()] } } });
server.middlewares.use(async (req, res, next) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1:4231');
    if (url.pathname.startsWith('/api/projects/')) return await handler(req, res, url.pathname, { galleryService: f.gallery, galleryRevisionService: revisions });
    if (url.pathname === '/demo/advance' && req.method === 'POST') {
      const state = await revisions.listBatchStatuses({ projectId: 'p' });
      const queued = state.batches.find((item) => item.pending > 0);
      if (queued) await complete(f, queued, bytes);
      return http.sendJson(res, 200, { completed: !!queued });
    }
    if (url.pathname === '/') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      return res.end(await server.transformIndexHtml('/', `<html lang="zh"><head><title>返修审核验收</title><meta name="viewport" content="width=device-width, initial-scale=1"/></head><body><div id="root"></div><script type="module" src="/@fs/${resolve('.scratch/ui-interaction/ui11-browser/entry.tsx').replaceAll('\\', '/')}"></script></body></html>`));
    }
    next();
  } catch (error) { http.sendJson(res, error.status ?? 500, { error: { code: error.code ?? 'DEMO_ERROR', message: error.message } }); }
});
await server.listen();
console.log(`返修审核验收 http://127.0.0.1:4231/ isolated fixture ${f.root}`);
