import { join } from 'node:path';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

/** Development-only, lazy, isolated demonstration. Never installs a model executor. */
export function uiDemoPlugin(projectRoot) {
  let fixture;
  return {
    name: 'ka-isolated-ui-demo', apply: 'serve',
    transformIndexHtml(html, context) {
      if (context.path.startsWith('/__demo')) return html;
      return html.replace('<div id="root"></div>', '<style>.command-root{height:calc(100dvh - 24px)!important;min-height:0!important}</style><a href="/__demo/" style="display:block;height:24px;box-sizing:border-box;text-align:center;background:#11141b;color:#cbd5e1;font:12px/24px system-ui;text-decoration:none">交互演示 · 隔离样例</a><div id="root"></div>');
    },
    configureServer(server) {
      server.middlewares.use(async (request, response, next) => {
        const url = new URL(request.url, 'http://localhost');
        if (!url.pathname.startsWith('/__demo/')) return next();
        try {
          if (url.pathname === '/__demo/') {
            response.setHeader('content-type', 'text/html; charset=utf-8');
            // API paths are restricted to the demonstration namespace in this document.
            response.setHeader('Content-Security-Policy', "connect-src http://127.0.0.1:4173/__demo/ http://localhost:4173/__demo/ ws://127.0.0.1:4173 ws://localhost:4173; object-src 'none'; base-uri 'self'");
            return response.end(await server.transformIndexHtml('/__demo/', `<html lang="zh-CN" class="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>交互演示 · KA</title></head><body><div id="root"></div><script type="module" src="/@fs/${join(projectRoot, '.scratch/ui-demo/bootstrap.mjs').replaceAll('\\', '/')}"></script></body></html>`));
          }
          if (!url.pathname.startsWith('/__demo/api/')) { response.statusCode = 404; return response.end(); }
          fixture ??= (async () => {
            const root = await mkdtemp(join(tmpdir(), 'ka-ui-demo-'));
            const { createDemoRoutes } = await import(pathToFileURL(join(projectRoot, '.scratch/ui-demo/routes.mjs')).href);
            return createDemoRoutes(projectRoot, root);
          })();
          await (await fixture)(request, response, url);
        } catch (error) {
          response.statusCode = error.statusCode || error.status || 500;
          response.setHeader('content-type', 'application/json; charset=utf-8');
          response.end(JSON.stringify({ ok: false, error: { code: error.code ?? 'DEMO_ERROR', message: error.message } }));
        }
      });
    },
  };
}
