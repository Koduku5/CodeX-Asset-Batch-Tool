import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';

const require = createRequire('C:/Users/liuzhuonan/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/package.json');
const { chromium } = require('playwright');
const server = await createServer({ configFile: false, cacheDir: resolve('.scratch/season-gallery/t06-layout-cache'), appType: 'custom',
  root: resolve('src/ui'), plugins: [react(), tailwind()], resolve: { alias: { '@': resolve('src/ui') } },
  server: { host: '127.0.0.1', port: 4207, strictPort: true, fs: { allow: [process.cwd()] } } });
server.middlewares.use(async (req, res, next) => {
  if (req.url !== '/layout-check') return next();
  const entry = resolve('.scratch/season-gallery/t06-regression-layout-entry.tsx').replaceAll('\\', '/');
  res.setHeader('content-type', 'text/html');
  res.end(await server.transformIndexHtml('/layout-check', `<html lang="zh"><head><meta name="viewport" content="width=device-width, initial-scale=1"/></head><body><div id="root"></div><script type="module" src="/@fs/${entry}"></script></body></html>`));
});
await server.listen();
const browser = await chromium.launch({ channel: 'msedge', headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, reducedMotion: 'reduce' });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('http://127.0.0.1:4207/layout-check');
  await page.getByRole('tree', { name: '项目列表' }).waitFor();
  const measure = async () => page.evaluate(() => {
    const list = document.querySelector('.command-project-list');
    const footer = document.querySelector('.command-sidebar-footer');
    const main = document.querySelector('.command-main');
    main.scrollTop = main.scrollHeight;
    return { overflow: getComputedStyle(list).overflowY, listHeight: list.clientHeight, listScrollHeight: list.scrollHeight,
      listBottom: list.getBoundingClientRect().bottom, footerTop: footer.getBoundingClientRect().top,
      footerBottom: footer.getBoundingClientRect().bottom, viewportHeight: innerHeight,
      actionBottom: document.querySelector('#last-action').getBoundingClientRect().bottom,
      dockTop: document.querySelector('#dock-obstacle').getBoundingClientRect().top,
      mainPadding: getComputedStyle(main).padding, mainScrollTop: main.scrollTop };
  });
  // Replay the previous declarations to prove this browser check catches both regressions.
  const previousStyle = await page.addStyleTag({ content: '.command-project-list { flex: 0 1 auto !important; grid-auto-rows: auto !important; overflow: visible !important; } .command-main { padding: 16px !important; transition: none !important; }' });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  const before = await measure();
  assert.equal(before.overflow, 'visible');
  assert.ok(before.actionBottom > before.dockTop, JSON.stringify(before));
  await previousStyle.evaluate((element) => element.remove());
  const after = await measure();
  assert.equal(after.overflow, 'auto');
  assert.ok(after.listScrollHeight > after.listHeight);
  assert.ok(after.listBottom <= after.footerTop + 1);
  assert.ok(after.footerBottom <= after.viewportHeight);
  assert.ok(after.actionBottom < after.dockTop);
  await page.getByRole('treeitem', { name: '测试项目 40', exact: true }).click();
  await page.getByRole('treeitem', { name: '测试项目 40', exact: true }).waitFor();
  assert.equal(await page.getByRole('treeitem', { name: '测试项目 40', exact: true }).getAttribute('aria-selected'), 'true');
  await page.screenshot({ animations: 'disabled', path: resolve('.scratch/season-gallery/t06-layout-fixed.png') });
  assert.deepEqual(errors, []);
  await writeFile(resolve('.scratch/season-gallery/t06-layout-evidence.json'), JSON.stringify({ before, after, errors }, null, 2));
  console.log('PASS: real sidebar with 40 projects scrolls, last project selectable, footer visible, final content above dock; previous CSS fails the same measurements.');
} finally {
  await browser.close();
  await server.close();
}
