import { cpus, totalmem } from 'node:os';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createPerformanceWorkbenchFixture } from '../tests/fixtures/production-workbench-performance.mjs';
import { readProductionWorkbench } from '../src/server/production-workbench-service.mjs';
import { invalidateProductionWorkbenchStatus } from '../src/server/production-workbench-status.mjs';
import { productionWorkbenchPageCacheRoot } from '../src/server/production-workbench-page-cache.mjs';

const option = name => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : null;
};
const percentile = (values, fraction) => [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * fraction) - 1)];
const summary = values => ({ runs: values.length,
  p50Ms: Number(percentile(values, 0.5).toFixed(2)), p95Ms: Number(percentile(values, 0.95).toFixed(2)),
  maxMs: Number(Math.max(...values).toFixed(2)), failures: 0 });
const countEvidenceFiles = async root => {
  let count = 0;
  const visit = async path => {
    for (const entry of await readdir(path, { withFileTypes: true }).catch(error => error.code === 'ENOENT' ? [] : Promise.reject(error))) {
      const target = join(path, entry.name);
      if (entry.isDirectory()) await visit(target);
      else if (target.includes(`${join('evidence', '')}`)) count += 1;
    }
  };
  await visit(root);
  return count;
};

const output = option('--output');
const root = await mkdtemp(join(tmpdir(), 'ka-workbench-cache-measure-'));
try {
  const fixture = await createPerformanceWorkbenchFixture(root);
  const samples = [];
  for (let index = 0; index < 5; index += 1) {
    await invalidateProductionWorkbenchStatus(fixture.project.projectRoot);
    const started = performance.now();
    await readProductionWorkbench(fixture.project, { workspaceRoot: fixture.workspace.workspaceRoot });
    samples.push(performance.now() - started);
  }
  const cacheRoot = productionWorkbenchPageCacheRoot(fixture.project.projectRoot);
  const report = { schemaVersion: 1, generatedAt: new Date().toISOString(),
    runtime: { platform: process.platform, arch: process.arch, node: process.version,
      cpuModel: cpus()[0]?.model ?? null, cpuCount: cpus().length, memoryBytes: totalmem() },
    fixture: { assetCount: 477 }, samples: { fullPageCacheBuild: summary(samples) },
    evidenceFilesAfterIndexBuild: await countEvidenceFiles(cacheRoot) };
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (output) await writeFile(resolve(output), serialized, 'utf8');
  process.stdout.write(serialized);
} finally {
  await rm(root, { recursive: true, force: true });
}
