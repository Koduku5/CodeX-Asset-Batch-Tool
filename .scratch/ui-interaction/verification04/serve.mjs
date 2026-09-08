// Real review services against a disposable workspace; never production data.
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';

const root = resolve(import.meta.dirname, '../../..');
const backend = resolve(process.env.KA_REVIEW_BACKEND_ROOT || root);
const { createWorkbenchFixture } = await import(pathToFileURL(join(backend, 'tests/fixtures/production-workbench.mjs')));
const { readProductionWorkbench } = await import(pathToFileURL(join(backend, 'src/server/production-workbench-service.mjs')));
const temporaryRoot = await mkdtemp(join(tmpdir(), 'ka-review-ui04-'));
const { project, supervisor, workspace } = await createWorkbenchFixture(temporaryRoot, { ambiguous: true });
const fixture = { name: 'review-service-fixture', configureServer(server) {
  server.middlewares.use(async (request, response, next) => {
    const path = request.url?.split('?')[0];
    if (!path?.startsWith('/api/projects/review-fixture/')) return next();
    try {
      let result;
      if (request.method === 'GET' && path.endsWith('/production-workbench')) result = { data: await readProductionWorkbench(project, { workspaceRoot: workspace.workspaceRoot }) };
      else if (request.method === 'POST') {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const input = { ...body, projectId: project.projectId };
        if (path.endsWith('/review/command')) result = await supervisor.applyReviewCommand(input);
        else if (path.endsWith('/review/undo')) result = await supervisor.undoReview(input);
        else if (path.endsWith('/review')) result = await supervisor.startReview(input);
        else return next();
      } else return next();
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ ok: true, ...result }));
    } catch (error) {
      response.statusCode = error.statusCode || 400;
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ error: { message: error.message } }));
    }
  });
} };
const port = Number(process.env.KA_REVIEW_PORT || 4234);
const server = await createServer({ configFile: false, root, plugins: [fixture, react(), tailwindcss()],
  resolve: { alias: { '@': resolve(root, 'src/ui') } }, server: { host: '127.0.0.1', port, strictPort: true } });
await server.listen();
console.log(JSON.stringify({ url: `http://127.0.0.1:${port}/.scratch/ui-interaction/verification04/workbench.html`, temporaryRoot, projectId: project.projectId }));
