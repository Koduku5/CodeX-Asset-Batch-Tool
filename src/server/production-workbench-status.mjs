import { join } from 'node:path';
import { rm } from 'node:fs/promises';
import { readIdentityJson } from './asset-identity-storage.mjs';
import { ensureSafeDirectory, assertSafePath } from './gallery/path-safety.mjs';
import { writeJsonFileAtomic } from './storage/atomic-json-file.mjs';
import { productionDigest, productionRoot, readProductionRuntimeStatus } from './production-workbench-storage.mjs';
import { productionWorkbenchPageCacheRoot } from './production-workbench-page-cache.mjs';
import {
  inspectReviewedProductionProof,
  ProductionPublicationProofError
} from './production-publication-proof.mjs';

const projectionPath = (root) => join(productionRoot(root), 'status.json');
export const invalidateProductionWorkbenchStatus = async (root) => {
  await Promise.all([projectionPath(root), join(productionRoot(root), 'review-index.json'),
    join(productionRoot(root), 'review-workspaces.json')]
    .map(path => rm(path, { force: true })));
  await rm(join(productionRoot(root), 'review-evidence'), { recursive: true, force: true });
  await rm(productionWorkbenchPageCacheRoot(root), { recursive: true, force: true });
};
const alive = (pid) => {
  if (!Number.isInteger(pid)) return false;
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; } catch { return false; }
};

const contentCounts = (production) => {
  const counts = { total: 0, ready: 0, generating: 0, failed: 0, stale: 0, missing: 0 };
  for (const item of Object.values(production?.assetsByKey ?? {})) {
    counts.total += 1;
    if (Object.hasOwn(counts, item.state)) counts[item.state] += 1;
  }
  return counts;
};

export function projectProductionWorkbenchStatus(data, state = null) {
  const production = data.production;
  const review = data.review;
  const projection = { version: 1, schemaVersion: 1, projectId: data.projectId,
    sourceKind: data.sourceKind, revision: data.revision ?? null,
    contentRevision: state?.revision ?? null, assetCount: data.assets.length,
    review: { available: Boolean(review?.canInitialize || review?.sourceRevision),
      canInitialize: review?.canInitialize === true, canEdit: review?.canEdit === true,
      unresolvedCount: review?.cases?.length ?? 0, sourceRevision: review?.sourceRevision ?? null },
    production: production ? { phase: production.phase, revision: production.revision,
      canGenerate: production.canGenerate, canRetry: production.canRetry,
      blockedReason: production.blockedReason,
      progress: structuredClone(production.progress), error: production.error ?? null,
      world: { state: production.world.state }, notes: contentCounts(production),
      lock: production.lock ? { state: production.lock.state, canLock: production.lock.canLock,
        blockedReason: production.lock.blockedReason ?? null, error: production.lock.error ?? null,
        operationId: production.lock.operationId ?? null, retryExpectedRevision: production.lock.retryExpectedRevision ?? null,
        result: production.lock.result ? { assetCount: production.lock.result.assetCount,
          formalAssetsSha256: production.lock.result.formalAssetsSha256,
          workbookSha256: production.lock.result.workbookSha256 } : null } : null } : null };
  return projection;
}

export async function writeProductionWorkbenchStatus(root, data, state = null) {
  const projection = projectProductionWorkbenchStatus(data, state);
  await ensureSafeDirectory(root, productionRoot(root));
  await assertSafePath(root, projectionPath(root), { type: 'file', mayBeMissing: true });
  await writeJsonFileAtomic(projectionPath(root), { ...projection, hash: productionDigest(projection) });
  return projection;
}

const readProjection = async (root) => {
  const { value } = await readIdentityJson(root, projectionPath(root));
  if (!value) return null;
  const { hash, ...projection } = value;
  if (projection.version !== 1 || projection.schemaVersion !== 1
    || typeof projection.projectId !== 'string' || !Number.isSafeInteger(projection.assetCount)
    || hash !== productionDigest(projection)) return null;
  return projection;
};

const effectiveRuntime = (runtime) => {
  if (!runtime) return null;
  const jobRunning = runtime.job?.status === 'running' && alive(runtime.job.ownerPid);
  const jobInterrupted = runtime.job?.status === 'running' && !jobRunning;
  const lockPublishing = runtime.lock?.state === 'publishing' && alive(runtime.lock.ownerPid);
  const lockInterrupted = runtime.lock?.state === 'publishing' && !lockPublishing;
  return { ...runtime,
    job: runtime.job ? { ...runtime.job, status: jobInterrupted ? 'failed' : runtime.job.status,
      error: jobInterrupted ? '生成服务已中断，已成功的内容仍保留；重试将先核对原任务。' : runtime.job.error } : null,
    lock: runtime.lock ? { ...runtime.lock, state: lockInterrupted ? 'failed' : runtime.lock.state,
      error: lockInterrupted ? '发布服务已中断，请重试原操作。' : runtime.lock.error } : null };
};

export async function readProductionWorkbenchStatus(project) {
  const [projection, rawRuntime] = await Promise.all([
    readProjection(project.projectRoot), readProductionRuntimeStatus(project.projectRoot)
  ]);
  if (!projection || projection.projectId !== project.projectId) return null;
  const runtime = effectiveRuntime(rawRuntime);
  const newerRuntime = runtime && runtime.contentRevision !== projection.contentRevision;
  let production = projection.production;
  if (production && newerRuntime) {
    const job = runtime.job;
    const lock = runtime.lock;
    const generating = job?.status === 'running';
    const failedJob = job?.status === 'failed' || job?.outcomeUnknown;
    production = { ...production,
      phase: generating ? 'generating' : failedJob || production.phase === 'generating' ? 'editing' : production.phase,
      error: failedJob ? job.error ?? '制作内容生成需要恢复。' : production.error,
      progress: failedJob ? { ...production.progress,
        failed: Math.max(production.progress.failed, job.failureCount || 1) } : production.progress,
      lock: lock ? { ...(production.lock ?? {}), state: lock.state, operationId: lock.operationId,
        error: lock.error, result: lock.result } : production.lock };
  }
  if (production?.lock?.state === 'published') {
    try {
      await inspectReviewedProductionProof({
        projectRoot: project.projectRoot,
        operationId: production.lock.operationId,
        expectedResult: production.lock.result
      });
    } catch (error) {
      const message = error instanceof ProductionPublicationProofError
        ? error.kind === 'workbook-path'
          ? '资产表发布路径与当前项目不一致'
          : '当前制作资料与资产表发布记录不一致，请在工作台核对'
        : error.message;
      production = { ...production, lock: { ...production.lock, state: 'failed', error: message } };
    }
  }
  const active = production?.phase === 'generating' || production?.lock?.state === 'publishing';
  return { schemaVersion: 1, projectId: projection.projectId, sourceKind: projection.sourceKind,
    revision: productionDigest([projection.revision, projection.contentRevision, runtime?.contentRevision]),
    assetCount: projection.assetCount, review: projection.review, production,
    active, pollAfterMs: active ? 1500 : 5000 };
}
