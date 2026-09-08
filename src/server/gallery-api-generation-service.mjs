import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { canonicalSha256 } from '../../engine/scripts/lib/pipeline_runtime.mjs';
import { withImagegenPoolTransaction } from '../../engine/scripts/lib/imagegen-pool-transaction.mjs';
import { getImageRevisionPaths, resolveRevisionSourcePath, resolveRevisionOutputPath, ensureImageRevisionCache } from '../../engine/scripts/lib/image-revision/paths.mjs';
import { readImageRevisionQueue } from '../../engine/scripts/lib/image-revision/queue-store.mjs';
import { readImageRevisionProgress, writeImageRevisionProgress, assertProgressMatchesQueueItem } from '../../engine/scripts/lib/image-revision/progress-contracts.mjs';
import { readDerivationBatches } from '../../engine/scripts/lib/image-revision/derivation-batch-store.mjs';
import { assertRevisionSourceUnchanged, ensureRevisionOutputParent, readRevisionOutputSnapshot } from '../../engine/scripts/lib/image-revision/file-contracts.mjs';
import { makeGalleryReceipt, writeGalleryReceiptImmutable } from '../../engine/scripts/lib/image-revision/receipt-contracts.mjs';
import { publishSeriesImage } from './storage/series-image-publication.mjs';
import { MAX_IMAGE_REVISION_ATTEMPTS } from '../../engine/scripts/lib/image-revision/constants.mjs';

export function createGalleryApiGenerationService({ resolveProjectRoot, configuration, client,
  withGalleryMutation = async (_id, operation) => operation(), onError = () => {} }) {
  const flights = new Map();
  const resolve = async (projectId) => {
    const value = await resolveProjectRoot(projectId);
    return ensureImageRevisionCache(getImageRevisionPaths(typeof value === 'string' ? value : value.rootPath ?? value.projectRoot));
  };
  const mutate = (paths, operation) => withImagegenPoolTransaction({ lockPath: paths.queueMutationLockPath,
    lock: { kind: 'gallery_api_progress', key: 'progress', leaseMode: 'transient' }, operation });
  const runItem = async (projectId, paths, item) => {
    const snapshot = item.executionSnapshot;
    let state;
    const save = (changes) => mutate(paths, async () => {
      const queue = await readImageRevisionQueue(paths);
      const current = queue.items.find((entry) => entry.imageId === item.imageId);
      if (!current || current.inputFingerprint !== item.inputFingerprint) throw new Error('API 任务冻结身份已变化');
      const progress = await readImageRevisionProgress(paths);
      state = { ...(progress.items[item.imageId] ?? state), ...changes, updatedAt: new Date().toISOString() };
      progress.items[item.imageId] = state;
      await writeImageRevisionProgress(paths, progress);
    });
    const progress = await readImageRevisionProgress(paths);
    state = progress.items[item.imageId]; assertProgressMatchesQueueItem(state, item);
    if (state?.status === 'completed' || state?.status === 'failed') return;
    if (!state) await withGalleryMutation(projectId, () => save({ status: 'generating', backend: 'api', batchId: item.batchId, imageId: item.imageId,
      inputFingerprint: item.inputFingerprint, sourceSha256: item.sourceSha256, outputPath: item.outputPath,
      configurationId: snapshot.configurationId, attempts: 1, api: {}, error: '', claimedAt: new Date().toISOString() }));
    try {
      const session = await configuration.session({ projectId, snapshot });
      const source = resolveRevisionSourcePath(paths, item.sourcePath);
      const sourceSnapshot = await assertRevisionSourceUnchanged(paths, item, source);
      const reference = { bytes: await readFile(source.absolute), sha256: item.sourceSha256 };
      const result = await client.execute({ session, snapshot, executionId: `${item.imageId}:${state.attempts}`,
        prompt: item.effectivePrompt, aspectRatio: item.parameters.aspectRatio === 'inherit' ? snapshot.aspectRatio : item.parameters.aspectRatio,
        reference, checkpoint: state.api, saveCheckpoint: (api) => save({ api }),
        onStatus: (remote) => save({ remoteStatus: remote.status, queuePosition: remote.queuePosition }) });
      // The published queue remains the authority. No Codex worker evidence is
      // fabricated for a remote API result; its exact prompt and task are kept.
      await withGalleryMutation(projectId, () => mutate(paths, async () => {
        const queue = await readImageRevisionQueue(paths);
        const current = queue.items.find((entry) => entry.imageId === item.imageId);
        if (!current || current.inputFingerprint !== item.inputFingerprint) throw new Error('API 任务在结果保存前已变化');
        await assertRevisionSourceUnchanged(paths, item, source);
        const output = resolveRevisionOutputPath(paths, item.outputPath);
        await ensureRevisionOutputParent(paths, output);
        await publishSeriesImage(paths.skillRoot, output.absolute, result.bytes);
        const outputSnapshot = await readRevisionOutputSnapshot(paths, output);
        if (outputSnapshot.sha256 !== result.pngSha256) throw new Error('API 输出图片摘要不一致');
        const completedAt = state.api.completedAt ?? new Date().toISOString();
        // Record the stable receipt timestamp before its immutable publication.
        const latest = await readImageRevisionProgress(paths);
        state = { ...latest.items[item.imageId], api: { ...state.api, completedAt }, updatedAt: completedAt };
        latest.items[item.imageId] = state; await writeImageRevisionProgress(paths, latest);
        const receipt = makeGalleryReceipt({ item, sourceSnapshot, outputSnapshot,
          usedPrompt: item.effectivePrompt, createdAt: completedAt, backend: 'api' });
        const gallery = await writeGalleryReceiptImmutable(paths, receipt);
        latest.items[item.imageId] = { ...state, status: 'completed', completedAt, updatedAt: completedAt,
          file: { sha256: outputSnapshot.sha256, size: outputSnapshot.size, width: outputSnapshot.width, height: outputSnapshot.height },
          galleryReceiptPath: gallery.path, remoteTaskId: result.remoteTaskId, modelId: result.modelId, error: '' };
        await writeImageRevisionProgress(paths, latest);
      }));
    } catch (error) {
      await save({ status: 'failed', terminal: true, retryable: false, failureCode: error.code ?? 'API_CONNECTION_INTERRUPTED',
        error: String(error.message ?? 'API 出图失败').slice(0, 2000) });
    }
  };
  const run = async ({ projectId }) => {
    const paths = await resolve(projectId);
    // Distinct servers cannot execute the same project API queue concurrently.
    return withImagegenPoolTransaction({ lockPath: join(paths.revisionCacheDir, '.api-execution.lock'),
      lock: { kind: 'gallery_api_execution', key: projectId, leaseMode: 'transient' }, operation: async () => {
        const queue = await readImageRevisionQueue(paths);
        const groups = Map.groupBy(queue.items.filter((item) => item.executionSnapshot?.backend === 'api'),
          (item) => item.executionSnapshot.configurationId);
        for (const items of groups.values()) {
          let next = 0;
          await Promise.all(Array.from({ length: Math.min(items.length, items[0].executionSnapshot.maxWorkers) }, async () => {
            while (next < items.length) {
              const item = items[next++];
              const owner = (await readDerivationBatches(paths)).batches.find((batch) => batch.batchId === item.batchId);
              if (owner?.state === 'running') await runItem(projectId, paths, item);
            }
          }));
        }
      } });
  };
  const reconcile = ({ projectId }) => {
    if (!flights.has(projectId)) {
      const flight = run({ projectId }).catch(onError).finally(() => { if (flights.get(projectId) === flight) flights.delete(projectId); });
      flights.set(projectId, flight);
    }
  };
  const retry = async ({ projectId, batchId }) => {
    const paths = await resolve(projectId);
    await mutate(paths, async () => {
      const progress = await readImageRevisionProgress(paths);
      for (const state of Object.values(progress.items)) if (state.backend === 'api' && state.batchId === batchId && state.status === 'failed') {
        if (state.attempts >= MAX_IMAGE_REVISION_ATTEMPTS) continue;
        if (state.failureCode === 'API_TASK_FAILED') { state.api = {}; state.attempts++; }
        state.status = 'generating'; state.error = ''; delete state.terminal; delete state.retryable;
      }
      await writeImageRevisionProgress(paths, progress);
    });
    reconcile({ projectId });
  };
  return { reconcile, retry, wait: ({ projectId }) => flights.get(projectId) ?? Promise.resolve() };
}
