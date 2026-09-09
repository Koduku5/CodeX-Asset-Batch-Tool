import { canonicalSha256 } from '../../engine/scripts/lib/pipeline_runtime.mjs';
import { readDerivationBatches, withDerivationBatches, assertDerivationQueueMatches } from '../../engine/scripts/lib/image-revision/derivation-batch-store.mjs';
import { readImageRevisionQueue } from '../../engine/scripts/lib/image-revision/queue-store.mjs';
import { submitFrozenDerivationItem } from '../../engine/scripts/lib/image-revision/derivation-queue.mjs';
import { readImageRevisionProgress } from '../../engine/scripts/lib/image-revision/progress-contracts.mjs';
import { normalizeDerivationDemand, findDemandSourceStyle, validateDemandCatalog } from './gallery-derivation-batch-contracts.mjs';
import { MAX_IMAGE_REVISION_ATTEMPTS } from '../../engine/scripts/lib/image-revision/constants.mjs';
import { getImageRevisionPaths } from '../../engine/scripts/lib/image-revision/paths.mjs';

export function createGalleryDerivationBatchService({ resolveProject, galleryService, prepareItem,
  submitItem = submitFrozenDerivationItem, supervisor = null, fail, apiRunner = null }) {
  const assertRoot = (batch, project) => {
    if (batch.projectRootIdentity !== project.rootIdentity) fail('DERIVATION_PROJECT_CHANGED', '衍生批次的项目身份已变化', { status: 409 });
  };
  const reconcile = async ({ projectId }) => {
    const project = await resolveProject(projectId);
    const observed = await readDerivationBatches(project.projectRoot);
    if (!observed.batches.some((batch) => batch.state === 'running')) return;
    for (const observedBatch of observed.batches) {
      if (observedBatch.state !== 'running') continue;
      for (const observedItem of observedBatch.items) {
        const ready = await withDerivationBatches(project.projectRoot, async (store, save) => {
          const batch = store.batches.find((entry) => entry.batchId === observedBatch.batchId);
          assertRoot(batch, project);
          if (batch.state !== 'running') return 'stopped';
          const index = batch.items.findIndex((entry) => entry.itemId === observedItem.itemId);
          const item = batch.items[index];
          const queue = await readImageRevisionQueue(project.projectRoot);
          assertDerivationQueueMatches(store, queue);
          if (item.frozen && queue.items.some((entry) => entry.imageId === item.frozen.imageId)) {
            if (item.error) { item.error = ''; await save(); }
            return false;
          }
          if (item.error) return false;
          try {
            if (item.frozen) return true;
            const demand = batch.request.items[index];
            if (!item.selectedImageId) {
              const { styles } = await galleryService.listStyles({ projectId });
              const style = findDemandSourceStyle(styles, demand.source);
              if (!style) throw new Error('等待的参考造型已不存在');
              const selected = demand.source.productId
                ? style.images.find((image) => image.groupId === demand.source.productId && image.isCurrent)
                : style.images.find((image) => image.imageId === style.currentImageId);
              if (!selected || selected.integrityStatus !== 'available') return false;
              item.selectedImageId = selected.imageId;
              await save();
            }
            item.frozen = await prepareItem({ projectId, imageIds: [item.selectedImageId],
              instruction: batch.request.instruction, parameters: batch.request.parameters,
              presetId: batch.request.presetId, presetSnapshot: batch.request.presetSnapshot,
              executionSnapshot: batch.request.executionSnapshot, target: demand.target },
            { batchId: batch.batchId, identityKey: `${batch.batchId}:${item.itemId}` });
            await save();
            return true;
          } catch (error) {
            item.error = String(error?.message ?? '衍生准备失败').slice(0, 500);
            await save();
            return false;
          }
        });
        if (ready === 'stopped') break;
        if (!ready) continue;
        try {
          await submitItem({ root: project.projectRoot, batchId: observedBatch.batchId, itemId: observedItem.itemId });
        } catch (error) {
          await withDerivationBatches(project.projectRoot, async (store, save) => {
            const batch = store.batches.find((entry) => entry.batchId === observedBatch.batchId);
            batch.items.find((entry) => entry.itemId === observedItem.itemId).error = String(error?.message ?? '衍生提交失败').slice(0, 500);
            await save();
          });
        }
      }
    }
    apiRunner?.reconcile({ projectId });
  };

  const create = async (input) => {
    const request = normalizeDerivationDemand(input, fail);
    const project = await resolveProject(input.projectId);
    const batchId = `rev-batch-${input.requestId}`;
    const requestFingerprint = canonicalSha256(request);
    await withDerivationBatches(project.projectRoot, async (store, save) => {
      const existing = store.batches.find((batch) => batch.batchId === batchId);
      if (existing) {
        assertRoot(existing, project);
        if (existing.requestFingerprint !== requestFingerprint) fail('DERIVATION_REQUEST_CONFLICT', '同一衍生请求编号已用于不同需求', { status: 409 });
        return;
      }
      const queue = await readImageRevisionQueue(project.projectRoot);
      if (queue.items.some((item) => item.batchId === batchId)) fail('DERIVATION_REQUEST_CONFLICT', '该请求编号已用于图片任务', { status: 409 });
      const { styles } = await galleryService.listStyles({ projectId: input.projectId });
      const labels = validateDemandCatalog(request, styles, fail);
      const now = new Date().toISOString();
      const batch = { batchId, projectRootIdentity: project.rootIdentity, requestFingerprint,
        request, state: 'running', createdAt: now, updatedAt: now,
        items: request.items.map((item, index) => ({
          itemId: canonicalSha256(['derivation-demand', batchId, index]).slice(0, 32),
          ...labels[index], selectedImageId: item.source.imageId ?? null, frozen: null, error: ''
        })) };
      // Freeze every new saved-preset request before publishing the batch, so
      // recovery never re-resolves a changed preset or a changed main image.
      if (request.presetSnapshot) {
        for (const item of batch.items) item.frozen = await prepareItem({ projectId: input.projectId,
          imageIds: [item.selectedImageId], presetId: request.presetId, presetSnapshot: request.presetSnapshot,
          executionSnapshot: request.executionSnapshot,
          instruction: request.instruction, parameters: request.parameters },
        { batchId, identityKey: `${batchId}:${item.itemId}` });
      }
      store.batches.push(batch);
      await save();
    });
    await reconcile({ projectId: input.projectId });
    return get({ projectId: input.projectId, batchId });
  };

  const list = async ({ projectId }, { resolveWaiting = true } = {}) => {
    if (resolveWaiting) await reconcile({ projectId });
    const project = await resolveProject(projectId);
    const [store, progress, queue] = await Promise.all([readDerivationBatches(project.projectRoot),
      readImageRevisionProgress(getImageRevisionPaths(project.projectRoot)), readImageRevisionQueue(project.projectRoot)]);
    assertDerivationQueueMatches(store, queue);
    const runtime = supervisor ? (await supervisor.listBatches({ projectId })).batches : [];
    return { version: 1, projectId, batches: [...store.batches].reverse().map((batch) => {
      assertRoot(batch, project);
      const execution = runtime.find((entry) => entry.batchId === batch.batchId);
      const items = batch.items.map((item) => {
        const state = item.frozen ? progress.items[item.frozen.imageId] : null;
        const submitted = item.frozen && queue.items.some((entry) => entry.imageId === item.frozen.imageId);
        const status = state?.status === 'completed' ? 'completed'
          : ['generating', 'claim_pending'].includes(state?.status) ? 'active'
            : batch.state === 'cancelled' ? 'cancelled'
              : item.error || state?.status === 'failed' && (state.terminal || state.attempts >= MAX_IMAGE_REVISION_ATTEMPTS)
                || submitted && execution?.status === 'failed' ? 'failed'
                : !item.frozen ? 'waiting_reference' : 'queued';
        return { sourceLabel: item.sourceLabel, targetLabel: item.targetLabel, status,
          sourceImageId: item.selectedImageId, imageId: item.frozen?.imageId ?? null,
          targetStyleId: item.frozen?.imageOwner.galleryStyleId ?? null,
          message: status === 'cancelled' ? '已取消，未领取项不会继续派发'
            : status === 'completed' ? '图片已生成，可在图库查看'
              : batch.state === 'paused' && ['queued', 'waiting_reference'].includes(status) ? '已暂停，继续后恢复等待或派发'
                : item.error || (state?.backend === 'api' ? state.error : '') || (status === 'waiting_reference' ? `等待 ${item.sourceLabel} 的有效参考图片`
            : execution?.message ?? '') };
      });
      const counts = Object.fromEntries(['waiting_reference', 'queued', 'active', 'completed', 'failed', 'cancelled'].map((status) => [status, items.filter((item) => item.status === status).length]));
      const terminal = counts.completed + counts.failed + counts.cancelled === items.length;
      const status = batch.state === 'cancelled' ? counts.active ? 'cancelling' : 'cancelled'
        : terminal ? counts.failed ? 'completed_with_failures' : 'completed'
          : batch.state === 'paused' ? counts.active ? 'pausing' : 'paused'
            : counts.active ? 'active' : counts.queued ? 'queued' : 'waiting_reference';
      const controlMessage = { paused: '衍生批次已暂停，继续后恢复等待或派发',
        pausing: '衍生批次暂停收尾中，在途任务仍需完成安全收尾',
        cancelled: '衍生批次已取消，已完成图片保留',
        cancelling: '衍生批次取消收尾中，未领取项停止，在途任务仍需完成安全收尾',
        completed: '衍生批次已完成，可在图库查看图片',
        completed_with_failures: '衍生批次处理结束，失败原因见需求明细' }[status];
      return { version: 1, projectId, batchId: batch.batchId, status, state: batch.state,
        createdAt: batch.createdAt, updatedAt: batch.updatedAt, total: items.length, ...counts, items,
        canPause: batch.state === 'running' && !terminal,
        canResume: batch.state === 'paused' && counts.completed !== items.length,
        canCancel: batch.state !== 'cancelled' && counts.completed !== items.length,
        execution: execution ? { runtimeStatus: execution.runtimeStatus, message: controlMessage ?? execution.message,
          canRedispatch: execution.canRedispatch, recovery: execution.recovery } : null,
        canRetry: batch.state !== 'cancelled' && (batch.items.some((item) => item.error)
          || batch.request.executionSnapshot?.backend === 'api' && batch.items.some((item) =>
            progress.items[item.frozen?.imageId]?.status === 'failed' && progress.items[item.frozen.imageId].attempts < MAX_IMAGE_REVISION_ATTEMPTS)
          || execution?.canRedispatch === true) };
    }) };
  };
  const get = async ({ projectId, batchId }) => {
    const batch = (await list({ projectId }, { resolveWaiting: false })).batches.find((item) => item.batchId === batchId);
    if (!batch) fail('DERIVATION_BATCH_NOT_FOUND', '衍生批次不存在', { status: 404 });
    return batch;
  };
  const control = async ({ projectId, batchId, action }) => {
    if (!['pause', 'resume', 'cancel', 'retry'].includes(action)) fail('INVALID_DERIVATION_CONTROL', '衍生批次操作无效');
    const project = await resolveProject(projectId);
    await withDerivationBatches(project.projectRoot, async (store, save) => {
      const batch = store.batches.find((item) => item.batchId === batchId);
      if (!batch) fail('DERIVATION_BATCH_NOT_FOUND', '衍生批次不存在', { status: 404 });
      assertRoot(batch, project);
      if (batch.state === 'cancelled' && action !== 'cancel') fail('DERIVATION_BATCH_CANCELLED', '已取消的批次不能恢复', { status: 409 });
      if (action === 'retry') batch.items.forEach((item) => { item.error = ''; });
      else batch.state = { pause: 'paused', resume: 'running', cancel: 'cancelled' }[action];
      batch.updatedAt = new Date().toISOString();
      await save();
    });
    if (action === 'retry' && supervisor) {
      const status = (await supervisor.listBatches({ projectId })).batches.find((entry) => entry.batchId === batchId);
      if (status?.canRedispatch) await supervisor.requestRedispatch({ projectId, batchId });
    }
    if (action === 'retry') await apiRunner?.retry({ projectId, batchId });
    if (['resume', 'retry'].includes(action)) await reconcile({ projectId });
    return get({ projectId, batchId });
  };
  return { create, list, get, control, reconcile };
}
