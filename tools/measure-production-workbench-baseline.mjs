import { createServer as createHttpServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { cpus, tmpdir, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer as createViteServer } from 'vite';
import { createPerformanceWorkbenchFixture } from '../tests/fixtures/production-workbench-performance.mjs';
import { createWorkbenchFixture } from '../tests/fixtures/production-workbench.mjs';
import { readProductionWorkbench } from '../src/server/production-workbench-service.mjs';
import { handleProductionWorkbenchApiRoute } from '../src/server/routes/api/production-workbench-api-route.mjs';
import { handleScreenplayProjectApiRoute } from '../src/server/routes/api/screenplay-project-api-routes.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..');
const valueAfter = name => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
};
const playwrightModule = valueAfter('--playwright') || process.env.KA_PLAYWRIGHT_MODULE;
const browserExecutable = valueAfter('--browser') || process.env.KA_BROWSER_EXECUTABLE;
const outputPath = valueAfter('--output');
if (!playwrightModule) throw new Error('pass --playwright <absolute module path> or KA_PLAYWRIGHT_MODULE');

const summary = values => {
  const ordered = [...values].sort((a, b) => a - b);
  const at = percentile => ordered[Math.min(ordered.length - 1, Math.ceil(ordered.length * percentile) - 1)] ?? null;
  return { count: ordered.length, p50Ms: at(0.5), p95Ms: at(0.95), maxMs: ordered.at(-1) ?? null, failures: 0 };
};
const exactRequestKeys = (value, keys) => {
  if (!value || Object.keys(value).sort().join('\0') !== [...keys].sort().join('\0')) throw Object.assign(new Error('invalid request'), { status: 400 });
  return value;
};
const readJsonBody = async request => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
};
const readTraceCounts = async (fixture, count, name) => {
  const tracePath = join(fixtureRoot, `${name}-fs-trace.json`);
  const args = ['--trace-events-enabled', '--trace-event-categories=node.fs.sync,node.fs.async',
    `--trace-event-file-pattern=${tracePath}`, join(repo, 'tools/read-production-workbench-baseline.mjs'),
    '--project-root', fixture.project.projectRoot, '--project-id', fixture.project.projectId,
    '--workspace-root', fixture.workspace.workspaceRoot, '--count', String(count)];
  await new Promise((resolveChild, rejectChild) => {
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'ignore', 'inherit'] });
    child.once('error', rejectChild); child.once('exit', code => code === 0 ? resolveChild() : rejectChild(new Error(`trace worker exited ${code}`)));
  });
  const trace = JSON.parse(await (await import('node:fs/promises')).readFile(tracePath, 'utf8'));
  const starts = trace.traceEvents.filter(event => ['b', 'B'].includes(event.ph) && String(event.cat).includes('node.fs'));
  const operationsByName = Object.fromEntries([...new Set(starts.map(event => event.name))].sort().map(operation =>
    [operation, starts.filter(event => event.name === operation).length]));
  return { reads: count, processIncludesModuleLoad: true,
    fileOperations: Object.entries(operationsByName).filter(([operation]) => !/dir|scan|close|write|rename|unlink|rmdir/i.test(operation)).reduce((sum, [, value]) => sum + value, 0),
    directoryOperations: Object.entries(operationsByName).filter(([operation]) => /dir|scan/i.test(operation)).reduce((sum, [, value]) => sum + value, 0), operationsByName };
};

const fixtureRoot = await mkdtemp(join(tmpdir(), 'ka-workbench-baseline-'));
let vite, http, browser;
try {
  const fixture = await createPerformanceWorkbenchFixture(fixtureRoot);
  const requests = [];
  const services = { ensureReady: async () => {}, softwareWorkspace: fixture.workspace,
    screenplayPipelineSupervisor: fixture.supervisor, screenplayPipelineDeliveryService: {},
    projectIndex: { resolveProject: async () => fixture.project } };
  const context = { HttpError: class HttpError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } },
    requireMethod: (request, ...allowed) => { const methods = allowed.flat(); if (!methods.includes(request.method)) throw Object.assign(new Error('method'), { status: 405 }); },
    requireEmptyBody: async () => {}, readJsonBody, exactRequestKeys,
    serviceHttpError: error => error, sendJson: (response, status, body) => {
      const bytes = Buffer.from(JSON.stringify(body));
      response.__baselineBytes = bytes.length;
      response.writeHead(status, { 'content-type': 'application/json', 'content-length': bytes.length }); response.end(bytes);
    } };
  vite = await createViteServer({ configFile: join(repo, 'vite.config.ts'), server: { middlewareMode: true, hmr: false }, appType: 'custom' });
  http = createHttpServer(async (request, response) => {
    const started = performance.now();
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    let route = 'other';
    try {
      if (pathname === '/__production-workbench-performance') {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end('<!doctype html><html><body><div id="root"></div><script type="module" src="/@vite/client"></script><script type="module" src="/@fs/'
          + join(repo, 'tests/browser/production-workbench-performance-entry.tsx').replaceAll('\\', '/') + '"></script></body></html>');
      } else if (await handleProductionWorkbenchApiRoute({ request, response, pathname, services, context })) route = pathname.includes('/production/') ? 'save' : 'workbench';
      else if (await handleScreenplayProjectApiRoute({ request, response, pathname, services, context })) route = 'status';
      else vite.middlewares(request, response, error => { if (error) throw error; });
    } catch (error) {
      response.writeHead(error.status ?? 500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { code: error.code ?? 'BASELINE_ERROR', message: error.message } }));
    } finally {
      if (route !== 'other') requests.push({ route, method: request.method, durationMs: performance.now() - started,
        responseBytes: response.__baselineBytes ?? 0, failed: response.statusCode >= 400 });
    }
  });
  await new Promise(resolveListen => http.listen(0, '127.0.0.1', resolveListen));
  const port = http.address().port;
  const url = `http://127.0.0.1:${port}/__production-workbench-performance?projectId=${fixture.project.projectId}`;
  const { chromium } = await import(pathToFileURL(resolve(playwrightModule)).href);
  browser = await chromium.launch({ headless: true, ...(browserExecutable ? { executablePath: resolve(browserExecutable) } : {}) });
  const cold = [];
  for (let index = 0; index < 5; index += 1) {
    const browserContext = await browser.newContext(); const page = await browserContext.newPage(); const started = performance.now();
    await page.goto(url); await page.getByText('477 个资产', { exact: false }).waitFor(); cold.push(performance.now() - started); await browserContext.close();
  }
  const browserContext = await browser.newContext(); const page = await browserContext.newPage();
  await page.goto(url); await page.getByText('477 个资产', { exact: false }).waitFor();
  const warm = [];
  for (let index = 0; index < 20; index += 1) { const started = performance.now(); await page.reload(); await page.getByText('477 个资产', { exact: false }).waitFor(); warm.push(performance.now() - started); }
  const switches = [], queue = page.locator('nav[aria-label="主体与造型制作清单"] button');
  for (let index = 1; index <= 20; index += 1) { const target = queue.nth(index * 10); const started = performance.now(); await target.click(); await target.waitFor({ state: 'visible' }); switches.push(performance.now() - started); }
  const searches = [], search = page.getByLabel('搜索制作队列');
  for (let index = 0; index < 20; index += 1) { const started = performance.now(); await search.fill('性能夹具道具900117'); await page.getByText('1 / 477', { exact: true }).waitFor(); searches.push(performance.now() - started); await search.fill(''); }
  await search.fill('性能夹具角色900106'); await page.getByText('1 / 477', { exact: true }).waitFor(); await queue.first().click();
  const editor = page.getByRole('textbox', { name: '制作说明', exact: true }); await editor.fill(`${await editor.inputValue()}\n浏览器基线保存。`);
  const saveStarted = performance.now(); await page.getByRole('button', { name: '保存制作说明' }).click();
  await page.getByText('已保存制作内容。', { exact: true }).waitFor(); const saveMs = performance.now() - saveStarted;
  for (let index = 0; index < 20; index += 1) await fetch(`http://127.0.0.1:${port}/api/projects/${fixture.project.projectId}/screenplay-pipeline`);
  const reviewFixture = await createWorkbenchFixture(join(fixtureRoot, 'review-operation'), { ambiguous: true });
  const review = await reviewFixture.supervisor.startReview({ projectId: reviewFixture.project.projectId });
  const reviewData = await readProductionWorkbench(reviewFixture.project);
  const reviewAsset = reviewData.assets.find(asset => reviewData.review.cases.some(reviewCase =>
    reviewCase.sides.some(side => side.draftAssetId === asset.key)));
  const structuralStarted = performance.now();
  await reviewFixture.supervisor.applyReviewCommand({ projectId: reviewFixture.project.projectId,
    operationId: 'baseline-keep-independent', sourceRevision: review.draft.reference,
    command: { type: 'keep_independent', draftAssetIds: [reviewAsset.key] } });
  const structuralMs = performance.now() - structuralStarted;
  const fileSystem = { coldProcess: await readTraceCounts(fixture, 1, 'cold'), warmProcess: await readTraceCounts(fixture, 20, 'warm') };
  const report = { schemaVersion: 1, generatedAt: new Date().toISOString(), runtime: { platform: process.platform, arch: process.arch,
    node: process.version, cpuModel: cpus()[0]?.model ?? null, cpuCount: cpus().length, memoryBytes: totalmem(),
    browserExecutable: browserExecutable ? resolve(browserExecutable) : 'playwright-managed', headlessChromium: true,
    conditions: { coldOpen: 'new isolated browser context; retained server and project fixture',
      warmOpen: 'same browser context and retained server; full page reload', fileSystem: 'fresh Node process; module load included' } }, fixture: { assetCount: 477,
    sourceKind: fixture.workbench.sourceKind, formalRevision: fixture.formal.sha256 }, samples: { coldOpen: summary(cold), warmOpen: summary(warm),
    clickFeedback: summary(switches), cachedSwitch: summary(switches), search: summary(searches),
    save: summary([saveMs]), structuralOperation: summary([structuralMs]), fileSystem,
    api: Object.fromEntries(['workbench', 'save', 'status'].map(route => {
      const rows = requests.filter(item => item.route === route); return [route, { ...summary(rows.map(item => item.durationMs)),
        maxResponseBytes: Math.max(0, ...rows.map(item => item.responseBytes)), failures: rows.filter(item => item.failed).length }]; })) } };
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (outputPath) await writeFile(resolve(outputPath), serialized, 'utf8');
  process.stdout.write(serialized);
} finally {
  await browser?.close(); await new Promise(resolveClose => http ? http.close(resolveClose) : resolveClose()); await vite?.close();
  await rm(fixtureRoot, { recursive: true, force: true });
}
