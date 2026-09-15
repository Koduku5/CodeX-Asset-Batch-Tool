import { cpus, tmpdir } from 'node:os';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createPerformanceWorkbenchFixture } from '../tests/fixtures/production-workbench-performance.mjs';
import { screenplayStoragePaths } from '../engine/scripts/lib/project-storage-layout.mjs';
import { resolveProjectScreenplayRoot } from '../src/server/project-storage/layout.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const valueAfter = name => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
};
const outputPath = valueAfter('--output');
const summary = values => {
  const ordered = [...values].sort((left, right) => left - right);
  const at = percentile => ordered[Math.min(ordered.length - 1, Math.ceil(ordered.length * percentile) - 1)] ?? null;
  return { runs: ordered.length, p50Ms: at(0.5), p95Ms: at(0.95), maxMs: ordered.at(-1) ?? null };
};

const root = await mkdtemp(join(tmpdir(), 'ka-workbench-structural-'));
try {
  const fixture = await createPerformanceWorkbenchFixture(root);
  // Structural review is intentionally measured before final identity sealing.
  // Keep the 477-row formal projection but remove only this disposable
  // fixture's seal pointer so the existing review revision remains mutable.
  const storage = screenplayStoragePaths(await resolveProjectScreenplayRoot(fixture.project.projectRoot));
  await rm(storage.identitySealCurrent, { force: true });
  let review = await fixture.supervisor.startReview({ projectId: fixture.project.projectId });
  const source = review.draft.assets.find(asset => asset.draftAssetId && !asset.identity?.entityId)
    ?? review.draft.assets.find(asset => asset.draftAssetId);
  const target = review.draft.assets.find(asset => asset.draftAssetId !== source?.draftAssetId
    && asset.category === source?.category);
  if (!source?.draftAssetId || !target?.draftAssetId) throw new Error('structural performance fixture targets are missing');
  const timings = [];
  const responseBytes = [];
  let failures = 0;
  for (let index = 0; index < 20; index += 1) {
    const command = index % 2 === 0
      ? { type: 'assign_entity', draftAssetId: source.draftAssetId, targetDraftAssetId: target.draftAssetId }
      : { type: 'detach_entity', draftAssetId: source.draftAssetId };
    const started = performance.now();
    try {
      const result = await fixture.supervisor.applyReviewCommand({ projectId: fixture.project.projectId,
        sourceRevision: review.draft.reference, operationId: `structural-performance-${index + 1}`, command });
      timings.push(Math.round((performance.now() - started) * 100) / 100);
      if (!result.workbenchChangeSet?.workspaces?.invalidatedKeys?.length
        || !result.workbenchChangeSet?.evidence?.invalidatedAssetKeys?.length) {
        throw new Error('structural change set omitted an affected projection');
      }
      responseBytes.push(Buffer.byteLength(JSON.stringify(result.workbenchChangeSet)));
      review = result;
    } catch (error) {
      failures += 1;
      throw error;
    }
  }
  const report = { schemaVersion: 1, generatedAt: new Date().toISOString(), runtime: { node: process.version,
    cpuModel: cpus()[0]?.model ?? null }, fixture: { assetCount: fixture.workbench.assets.length },
  samples: { structuralAcknowledgement: { ...summary(timings), failures,
    maxResponseBytes: Math.max(...responseBytes) } } };
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (outputPath) await writeFile(resolve(repo, outputPath), serialized, 'utf8');
  process.stdout.write(serialized);
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
}
