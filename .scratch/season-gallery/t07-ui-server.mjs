import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { resolve } from 'node:path';
import { prepareStyleFixture } from '../../tests/support/gallery-style-fixture.mjs';
import { complete, revisedPng } from '../../tests/support/gallery-product-fixture.mjs';
import { createGalleryApiRouteHandler } from '../../src/server/routes/api/gallery-api-routes.mjs';
import * as http from '../../src/server/server-http.mjs';
import { readImageRevisionQueue } from '../../engine/scripts/lib/image-revision/queue-store.mjs';
import { createGalleryRevisionSupervisor } from '../../src/server/gallery-revision-supervisor.mjs';
import { createGalleryRevisionService } from '../../src/server/gallery-revision-service.mjs';
let f = await prepareStyleFixture({ after: () => {} });
const servicesFor = () => ({ galleryService: f.gallery, galleryRevisionService: createGalleryRevisionService({ galleryService: f.gallery, resolveProjectRoot: async () => f.root, materializeProjectRuntime: async () => {}, supervisor: createGalleryRevisionSupervisor({ resolveProjectRoot: async () => ({ rootPath: f.root }), scanProjects: async () => [{ projectId: 'p' }] }) }) });
let services = servicesFor();
const handle = createGalleryApiRouteHandler(http);
const server = await createServer({ cacheDir: resolve('.scratch/season-gallery/t07-ui-cache'), configFile: false, appType: 'custom', root: resolve('src/ui'),
 plugins: [react(), tailwind()], resolve: { alias: { '@': resolve('src/ui') } },
 server: { host: '127.0.0.1', port: 4207, strictPort: true, fs: { allow: [process.cwd()] } } });
server.middlewares.use(async (req, res, next) => {
 try {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/fixture/reset') { f = await prepareStyleFixture({ after: () => {} }, false, url.searchParams.get('external') === 'true'); services = servicesFor(); http.sendJson(res, 200, { root: f.root }); return; }
  if (url.pathname === '/fixture/complete' && req.method === 'POST') {
   const job = await complete(f, { batchId: url.searchParams.get('batchId') }, url.searchParams.get('repair') ? revisedPng : undefined);
   http.sendJson(res, 200, { job }); return;
  }
  if (url.pathname === '/fixture/state') {
   http.sendJson(res, 200, { root: f.root, sourceImageId: f.imageId, queue: await readImageRevisionQueue(f.root), styles: (await f.gallery.listStyles({ projectId: 'p' })).styles }); return;
  }
  if (url.pathname.startsWith('/api/projects/')) { await handle(req, res, url.pathname, services); return; }
  if (url.pathname === '/gallery-check') {
   const entry = resolve('.scratch/season-gallery/t07-ui-entry.tsx').replaceAll('\\', '/');
   res.setHeader('content-type', 'text/html'); res.end(await server.transformIndexHtml('/gallery-check', `<html lang="zh"><head><meta name="viewport" content="width=device-width, initial-scale=1"/></head><body><div id="root"></div><script type="module" src="/@fs/${entry}"></script></body></html>`)); return;
  }
  next();
 } catch (error) { console.error(error); http.sendJson(res, error.status ?? 500, { error: { code: error.code, message: error.message } }); }
});
await server.listen(); console.log('http://127.0.0.1:4207/gallery-check', f.root);
