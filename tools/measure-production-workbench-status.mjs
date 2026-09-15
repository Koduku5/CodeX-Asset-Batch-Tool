import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPerformanceWorkbenchFixture } from '../tests/fixtures/production-workbench-performance.mjs';
import { handleProductionWorkbenchApiRoute } from '../src/server/routes/api/production-workbench-api-route.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..');
const valueAfter = name => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
};
const outputPath = valueAfter('--output');
const summary = values => {
  const ordered = [...values].sort((a, b) => a - b);
  const at = percentile => ordered[Math.min(ordered.length - 1, Math.ceil(ordered.length * percentile) - 1)] ?? null;
  return { count: ordered.length, p50Ms: at(0.5), p95Ms: at(0.95), maxMs: ordered.at(-1) ?? null };
};

const fixtureRoot = await mkdtemp(join(tmpdir(), 'ka-workbench-status-'));
try {
  const fixture = await createPerformanceWorkbenchFixture(fixtureRoot);
  const services = { ensureReady: async () => {}, softwareWorkspace: fixture.workspace };
  const durations = []; const responseSizes = [];
  const context = { requireMethod: (request, method) => { if (request.method !== method) throw new Error('unexpected method'); },
    requireEmptyBody: async () => {}, serviceHttpError: error => error,
    sendJson: (response, status, body) => { response.status = status; response.body = body; } };
  const pathname = `/api/projects/${fixture.project.projectId}/production-workbench/status`;
  for (let index = 0; index < 25; index += 1) {
    const response = {}; const started = performance.now();
    await handleProductionWorkbenchApiRoute({ request: { method: 'GET' }, response, pathname, services, context });
    durations.push(performance.now() - started);
    responseSizes.push(Buffer.byteLength(JSON.stringify(response.body)));
    if (response.body.data.assetCount !== 477 || Object.hasOwn(response.body.data, 'assets')) throw new Error('invalid lightweight response');
  }
  const tracePath = join(fixtureRoot, 'status-fs-trace.json');
  const childArgs = ['--trace-events-enabled', '--trace-event-categories=node.fs.sync,node.fs.async',
    `--trace-event-file-pattern=${tracePath}`, join(repo, 'tools/read-production-workbench-status.mjs'),
    '--project-root', fixture.project.projectRoot, '--project-id', fixture.project.projectId, '--count', '20'];
  await new Promise((resolveChild, rejectChild) => {
    const child = spawn(process.execPath, childArgs, { stdio: ['ignore', 'ignore', 'inherit'] });
    child.once('error', rejectChild);
    child.once('exit', code => code === 0 ? resolveChild() : rejectChild(new Error(`status trace worker exited ${code}`)));
  });
  const trace = JSON.parse(await readFile(tracePath, 'utf8'));
  const starts = trace.traceEvents.filter(event => ['b', 'B'].includes(event.ph) && String(event.cat).includes('node.fs'));
  const operationsByName = Object.fromEntries([...new Set(starts.map(event => event.name))].sort().map(name =>
    [name, starts.filter(event => event.name === name).length]));
  const report = { schemaVersion: 1, generatedAt: new Date().toISOString(), fixture: { assetCount: 477,
    sourceKind: fixture.workbench.sourceKind }, statusApi: { ...summary(durations), maxResponseBytes: Math.max(...responseSizes),
    containsAssets: false, containsEvidence: false }, fileSystem: { reads: 20, processIncludesModuleLoad: true,
    operationsByName } };
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (outputPath) await writeFile(resolve(outputPath), serialized, 'utf8');
  process.stdout.write(serialized);
} finally {
  await rm(fixtureRoot, { recursive: true, force: true });
}
