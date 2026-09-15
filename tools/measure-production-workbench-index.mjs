import { createServer as createHttpServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { cpus, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer as createViteServer } from 'vite';
import { createPerformanceWorkbenchFixture } from '../tests/fixtures/production-workbench-performance.mjs';
import { handleProductionWorkbenchApiRoute } from '../src/server/routes/api/production-workbench-api-route.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const valueAfter = name => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
};
const playwrightModule = valueAfter('--playwright') || process.env.KA_PLAYWRIGHT_MODULE;
const browserExecutable = valueAfter('--browser') || process.env.KA_BROWSER_EXECUTABLE;
const outputPath = valueAfter('--output');
if (!playwrightModule) throw new Error('pass --playwright <absolute module path>');
const summary = values => {
  const ordered = [...values].sort((a, b) => a - b);
  const at = percentile => ordered[Math.min(ordered.length - 1, Math.ceil(ordered.length * percentile) - 1)] ?? null;
  return { count: ordered.length, p50Ms: at(0.5), p95Ms: at(0.95), maxMs: ordered.at(-1) ?? null };
};
const exactRequestKeys = (value, keys) => {
  if (!value || Object.keys(value).sort().join('\0') !== [...keys].sort().join('\0')) {
    throw Object.assign(new Error('invalid request'), { status: 400 });
  }
  return value;
};
const readJsonBody = async request => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
};

const fixtureRoot = await mkdtemp(join(tmpdir(), 'ka-workbench-index-'));
let vite, http, browser;
try {
  const fixture = await createPerformanceWorkbenchFixture(fixtureRoot);
  const requests = [];
  const services = { ensureReady: async () => {}, softwareWorkspace: fixture.workspace,
    screenplayPipelineSupervisor: fixture.supervisor, screenplayPipelineDeliveryService: {} };
  const routeContext = { requireMethod: (request, method) => { if (request.method !== method) throw new Error('method'); },
    requireEmptyBody: async () => {}, readJsonBody, exactRequestKeys, serviceHttpError: error => error,
    sendJson: (response, status, body) => { const bytes = Buffer.from(JSON.stringify(body)); response.__bytes = bytes.length;
      response.writeHead(status, { 'content-type': 'application/json', 'content-length': bytes.length }); response.end(bytes); } };
  vite = await createViteServer({ configFile: join(repo, 'vite.config.ts'), server: { middlewareMode: true, hmr: false }, appType: 'custom' });
  http = createHttpServer(async (request, response) => {
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    const started = performance.now();
    try {
      if (pathname === '/__production-workbench-performance') {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end('<!doctype html><html><body><div id="root"></div><script type="module" src="/@vite/client"></script><script type="module" src="/@fs/'
          + join(repo, 'tests/browser/production-workbench-performance-entry.tsx').replaceAll('\\', '/') + '"></script></body></html>');
      } else if (await handleProductionWorkbenchApiRoute({ request, response, pathname, services, context: routeContext })) {
        const route = pathname.endsWith('/index') ? 'index' : pathname.includes('/workspace/') ? 'workspace'
          : pathname.includes('/evidence/') ? 'evidence'
          : pathname.includes('/production/') ? 'save'
          : pathname.endsWith('/status') ? 'status' : 'workbench';
        requests.push({ route, durationMs: performance.now() - started, bytes: response.__bytes ?? 0 });
      } else vite.middlewares(request, response, error => { if (error) throw error; });
    } catch (error) { response.writeHead(error.status ?? 500).end(JSON.stringify({ error: { message: error.message } })); }
  });
  await new Promise(resolveListen => http.listen(0, '127.0.0.1', resolveListen));
  const port = http.address().port;
  const url = `http://127.0.0.1:${port}/__production-workbench-performance?projectId=${fixture.project.projectId}`;
  const { chromium } = await import(pathToFileURL(resolve(playwrightModule)).href);
  browser = await chromium.launch({ headless: true, ...(browserExecutable ? { executablePath: resolve(browserExecutable) } : {}) });
  // WPF ships a compiled frontend. Compile the development-only Vite module
  // graph before timing browser contexts so the cold interaction samples do
  // not include a cost that the packaged WebView2 application cannot incur.
  const harnessContext = await browser.newContext();
  const harnessPage = await harnessContext.newPage();
  await harnessPage.goto(`${url}&manual=1`);
  await harnessPage.getByRole('button', { name: '打开出图队列' }).waitFor();
  await harnessContext.close();
  const cold = [], coldWorkspace = [];
  const defaultAssetName = fixture.workbench.assets[0].assetName;
  for (let index = 0; index < 5; index += 1) {
    const context = await browser.newContext(); const page = await context.newPage(); const started = performance.now();
    await page.goto(url); await page.getByText('477 个资产', { exact: false }).waitFor(); cold.push(performance.now() - started);
    await page.getByRole('heading', { name: defaultAssetName, exact: true }).waitFor(); coldWorkspace.push(performance.now() - started); await context.close();
  }
  const context = await browser.newContext(); const page = await context.newPage();
  const shell = [];
  await page.goto(`${url}&manual=1`);
  for (let index = 0; index < 20; index += 1) {
    await page.getByRole('button', { name: '打开出图队列' }).click();
    await page.getByRole('heading', { name: '出图队列检查编辑' }).waitFor();
    shell.push(await page.evaluate(() => window.__queueShellMs));
    await page.getByRole('button', { name: '返回监听' }).click();
  }
  await page.getByRole('button', { name: '打开出图队列' }).click();
  await page.getByText('477 个资产', { exact: false }).waitFor();
  await page.getByRole('heading', { name: defaultAssetName, exact: true }).waitFor();
  const renderedRows = await page.locator('[data-index-row]').count();
  const searches = []; const search = page.getByLabel('搜索制作队列');
  for (let index = 0; index < 20; index += 1) {
    const started = performance.now(); await search.fill('性能夹具道具900117');
    await page.getByText('1 / 477', { exact: true }).waitFor();
    await page.getByRole('button', { name: /性能夹具道具900117/u }).waitFor(); searches.push(performance.now() - started);
    await search.fill(''); await page.getByText('477 / 477', { exact: true }).waitFor();
  }
  const nav = page.getByRole('navigation', { name: '主体与造型制作清单' });
  const switchIndexes = Array.from({ length: 20 }, (_, index) => 20 + index * 20);
  const uncachedSwitch = [];
  for (const itemIndex of switchIndexes) {
    await nav.evaluate((node, top) => { node.scrollTop = top; node.dispatchEvent(new Event('scroll')); }, itemIndex * 64);
    const row = page.locator(`[data-index-row="${itemIndex}"]`); await row.waitFor();
    const name = fixture.workbench.assets[itemIndex].assetName; const started = performance.now(); await row.click();
    await page.getByRole('heading', { name, exact: true }).waitFor(); uncachedSwitch.push(performance.now() - started);
  }
  const cachedSwitch = [];
  for (const itemIndex of [...switchIndexes].reverse()) {
    await nav.evaluate((node, top) => { node.scrollTop = top; node.dispatchEvent(new Event('scroll')); }, itemIndex * 64);
    const row = page.locator(`[data-index-row="${itemIndex}"]`); await row.waitFor();
    const name = fixture.workbench.assets[itemIndex].assetName; const started = performance.now(); await row.click();
    await page.getByRole('heading', { name, exact: true }).waitFor(); cachedSwitch.push(performance.now() - started);
  }
  const editableAsset = fixture.workbench.assets.find(asset => !asset.isReuse && fixture.workbench.production.assetsByKey[asset.key]?.canEdit);
  await search.fill(editableAsset.assetName);
  await page.getByRole('button', { name: new RegExp(editableAsset.assetName, 'u') }).click();
  const saveAcknowledgement = [];
  for (let index = 0; index < 20; index += 1) {
    const editor = page.getByRole('textbox', { name: '制作说明', exact: true });
    await editor.fill(`${await editor.inputValue()}\n${index === 0 ? '长文本段落。'.repeat(1_000) : ''}局部保存验收 ${index + 1}`);
    const saveButton = page.getByRole('button', { name: '保存制作说明', exact: true });
    const responseReady = page.waitForResponse(response => response.request().method() === 'PUT'
      && response.url().includes('/production-workbench/production/asset'));
    const started = performance.now();
    await saveButton.click();
    const response = await responseReady;
    if (!response.ok()) throw new Error(`save failed with ${response.status()}: ${await response.text()}`);
    await page.waitForFunction(button => button.disabled, await saveButton.elementHandle());
    saveAcknowledgement.push(performance.now() - started);
  }
  await search.fill('');
  const evidenceAssets = fixture.workbench.assets.filter(asset => asset.occurrences.length >= 100).slice(0, 2);
  for (const asset of evidenceAssets) {
    await search.fill(asset.assetName);
    await page.getByRole('button', { name: new RegExp(asset.assetName, 'u') }).click({ modifiers: ['Shift'] });
  }
  await search.fill('');
  for (const asset of evidenceAssets) await page.getByRole('heading', { name: asset.assetName, exact: true }).waitFor();
  const evidenceReady = [];
  for (let index = 0; index < 20; index += 1) {
    const asset = evidenceAssets[index % evidenceAssets.length];
    const side = page.locator(`[data-evidence-side="${asset.key}"]`);
    const started = performance.now();
    await side.getByRole('button', { name: `出场 ${asset.occurrences.length} 次` }).click();
    const pane = page.getByRole('region', { name: `${asset.assetName} 出场事实正文` });
    await pane.locator('[data-evidence-location]').first().waitFor();
    evidenceReady.push(performance.now() - started);
    await page.getByRole('button', { name: `收起${asset.assetName}阅读` }).click();
  }
  const evidencePanes = [];
  for (const asset of evidenceAssets) {
    const side = page.locator(`[data-evidence-side="${asset.key}"]`);
    await side.getByRole('button', { name: `出场 ${asset.occurrences.length} 次` }).click();
    const pane = page.getByRole('region', { name: `${asset.assetName} 出场事实正文` });
    await pane.locator('[data-evidence-location]').first().waitFor();
    await pane.getByRole('button', { name: /继续读取/u }).click();
    await page.waitForFunction(name => document.querySelector(`[aria-label="${name} 出场事实正文"]`)?.querySelectorAll('[data-evidence-location]').length >= 100, asset.assetName);
    evidencePanes.push(pane);
  }
  const firstLocator = evidencePanes[0].getByRole('button', { name: /定位证据/u }).first();
  const selectedText = await evidencePanes[0].locator('[data-evidence-location] p').first().evaluate(node => {
    const range = document.createRange(); range.selectNodeContents(node); const selection = document.getSelection();
    selection.removeAllRanges(); selection.addRange(range); return selection.toString();
  });
  await firstLocator.dispatchEvent('click');
  const located = evidencePanes[0].locator('[data-evidence-location].is-located');
  await located.waitFor();
  const anchorPointerEvents = await located.evaluate(node => getComputedStyle(node, '::before').pointerEvents);
  const selectionAfterLocate = await page.evaluate(() => document.getSelection()?.toString() ?? '');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await firstLocator.dispatchEvent('click');
  await located.waitFor();
  const reducedMotionAnimation = await located.evaluate(node => getComputedStyle(node, '::before').animationName);
  const dualEvidenceCounts = await Promise.all(evidencePanes.map(pane => pane.locator('[data-evidence-location]').count()));
  const warm = [], warmWorkspace = [];
  for (let index = 0; index < 20; index += 1) {
    const started = performance.now(); await page.reload();
    await page.getByRole('button', { name: '打开出图队列' }).click();
    await page.getByText('477 个资产', { exact: false }).waitFor(); warm.push(performance.now() - started);
    await page.getByRole('heading', { name: defaultAssetName, exact: true }).waitFor(); warmWorkspace.push(performance.now() - started);
  }
  await page.getByLabel('搜索制作队列').fill(editableAsset.assetName);
  await page.getByRole('button', { name: new RegExp(editableAsset.assetName, 'u') }).click();
  await page.getByRole('textbox', { name: '制作说明', exact: true }).waitFor();
  const savedTextRestored = (await page.getByRole('textbox', { name: '制作说明', exact: true }).inputValue()).includes('局部保存验收 20');
  const indexRequests = requests.filter(item => item.route === 'index');
  const workspaceRequests = requests.filter(item => item.route === 'workspace');
  const evidenceRequests = requests.filter(item => item.route === 'evidence');
  const saveRequests = requests.filter(item => item.route === 'save');
  const report = { schemaVersion: 1, generatedAt: new Date().toISOString(), runtime: { node: process.version,
    cpuModel: cpus()[0]?.model ?? null, browserExecutable: browserExecutable ? resolve(browserExecutable) : 'playwright-managed',
    developmentCompilerPrewarmed: true },
    fixture: { assetCount: 477 }, samples: { shellFeedback: summary(shell), coldIndexOpen: summary(cold),
      warmIndexOpen: summary(warm), coldDefaultWorkspace: summary(coldWorkspace), warmDefaultWorkspace: summary(warmWorkspace),
      uncachedSwitch: summary(uncachedSwitch), cachedSwitch: summary(cachedSwitch), search: summary(searches), renderedRows,
      evidenceReady: summary(evidenceReady), dualEvidenceCounts, anchorPointerEvents,
      selectionPreserved: selectedText.length > 0 && selectionAfterLocate === selectedText, reducedMotionAnimation,
      saveAcknowledgement: summary(saveAcknowledgement), savedTextRestored,
      indexApi: { ...summary(indexRequests.map(item => item.durationMs)), maxResponseBytes: Math.max(...indexRequests.map(item => item.bytes)) },
      workspaceApi: { ...summary(workspaceRequests.map(item => item.durationMs)), maxResponseBytes: Math.max(...workspaceRequests.map(item => item.bytes)) },
      evidenceApi: { ...summary(evidenceRequests.map(item => item.durationMs)), maxResponseBytes: Math.max(...evidenceRequests.map(item => item.bytes)) },
      saveApi: { ...summary(saveRequests.map(item => item.durationMs)), maxResponseBytes: Math.max(...saveRequests.map(item => item.bytes)) } } };
  if (renderedRows >= 80) throw new Error(`index virtualization rendered ${renderedRows} rows`);
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (outputPath) await writeFile(resolve(outputPath), serialized, 'utf8');
  process.stdout.write(serialized);
} finally {
  await browser?.close(); await new Promise(resolveClose => http ? http.close(resolveClose) : resolveClose()); await vite?.close();
  await rm(fixtureRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
}
