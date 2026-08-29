import path from 'node:path';

import {
  createRevisionBatchId
} from '../../engine/scripts/lib/image-revision/constants.mjs';
import { selectImageRevisionJob } from '../../engine/scripts/lib/image-revision/job-selection.mjs';
import { getImageRevisionPaths } from '../../engine/scripts/lib/image-revision/paths.mjs';
import { recoverPooledImageRevisionBatch } from '../../engine/scripts/lib/image-revision/pooled-worker.mjs';
import { readImageRevisionProgress } from '../../engine/scripts/lib/image-revision/progress-contracts.mjs';
import {
  enqueueImageRevisionBatch,
  readImageRevisionQueue,
  retryFailedPromptRedrawPreparations,
  settlePromptRedrawPreparation
} from '../../engine/scripts/lib/image-revision/queue-store.mjs';
import { createGalleryDerivationOperations } from './gallery-derivation-operations.mjs';
import { identifyCanonicalProjectRoot } from './gallery/path-safety.mjs';
import { createProjectPreparationScheduler } from './gallery/preparation-scheduler.mjs';
import { createPromptPreparationRecovery } from './gallery/preparation-recovery.mjs';
import {
  GalleryRevisionServiceError,
  batchState,
  fail,
  requireBatchId,
  requireImageIds,
  requireInstruction,
  requireProjectId,
  requireReferenceIds,
  requireRevisionMode,
  rootPathFromResolution,
  samePath
} from './gallery-revision/contracts.mjs';

export { GalleryRevisionServiceError } from './gallery-revision/contracts.mjs';

const REVISION_REQUEST_ID_PATTERN = /^[a-f0-9]{32}$/u;

// Queue persistence canonicalizes bounded text with trim() and relative paths
// before it writes them. Replay comparisons must use the same representation or
// a lost HTTP response can turn a legitimate retry into a false conflict.
const normalizedQueueText = (value) => String(value ?? '').trim();
const normalizedRelativePath = (value) => normalizedQueueText(value).replaceAll('\\', '/');

const sameReferenceSnapshots = (left, right) => Array.isArray(left)
  && Array.isArray(right)
  && left.length === right.length
  && left.every((reference, index) => {
    const expected = right[index];
    return reference?.imageId === expected?.imageId
      && normalizedRelativePath(reference?.sourcePath)
        === normalizedRelativePath(expected?.sourcePath)
      && reference?.sha256 === expected?.sha256
      && reference?.size === expected?.size;
  });

const samePresetSnapshot = (left, right) => (
  left === null && right === null
) || (
  left !== null && right !== null
  && left?.id === right?.id
  && left?.version === right?.version
  && left?.title === right?.title
);

const matchesRevisionRequest = (item, request) => {
  const expectedOperation = request.operation ?? null;
  const actualOperation = item.operation ?? null;
  if (normalizedQueueText(item.assetKey) !== normalizedQueueText(request.assetKey)
    || normalizedQueueText(item.assetId) !== normalizedQueueText(request.assetId)
    || normalizedQueueText(item.assetName) !== normalizedQueueText(request.assetName)
    || normalizedQueueText(item.assetType) !== normalizedQueueText(request.assetType)
    || item.parentImageId !== request.parentImageId
    || normalizedRelativePath(item.sourcePath) !== normalizedRelativePath(request.sourcePath)
    || item.sourceSha256 !== request.sourceSha256
    || item.sourceSize !== request.sourceSize
    || normalizedQueueText(item.projectRootIdentity)
      !== normalizedQueueText(request.projectRootIdentity)
    || normalizedQueueText(item.basePrompt) !== normalizedQueueText(request.basePrompt)
    || normalizedQueueText(item.revisionInstruction)
      !== normalizedQueueText(request.revisionInstruction)
    || actualOperation !== expectedOperation) {
    return false;
  }
  if (expectedOperation === 'prompt_redraw') {
    return item.promptRedraw?.sourceImageId === request.promptRedraw?.sourceImageId
      && item.promptRedraw?.sourcePromptSource === request.promptRedraw?.sourcePromptSource
      && sameReferenceSnapshots(
        item.promptRedraw?.referenceSnapshots,
        request.promptRedraw?.referenceSnapshots
      );
  }
  return samePresetSnapshot(item.presetSnapshot ?? null, request.presetSnapshot ?? null);
};

const matchesDurableReplayRequest = (
  items,
  { selectedImageIds, selectedReferenceIds, revisionInstruction, revisionMode, rootIdentity }
) => items.length === selectedImageIds.length
  && items.every((item, index) => {
    if (item.parentImageId !== selectedImageIds[index]
      || normalizedQueueText(item.projectRootIdentity) !== normalizedQueueText(rootIdentity)
      || normalizedQueueText(item.revisionInstruction)
        !== normalizedQueueText(revisionInstruction)) return false;
    if (revisionMode !== 'prompt_redraw') {
      return item.operation === undefined
        || item.operation === null
        || item.operation === 'derivation_revision';
    }
    const references = item.promptRedraw?.referenceSnapshots;
    return item.operation === 'prompt_redraw'
      && item.promptRedraw?.sourceImageId === selectedImageIds[index]
      && Array.isArray(references)
      && references.length === selectedReferenceIds.length
      && references.every((reference, referenceIndex) => (
        reference.imageId === selectedReferenceIds[referenceIndex]
      ));
  });

export function createGalleryRevisionService({
  galleryService,
  revisionReferenceStore = null,
  resolveProjectRoot,
  materializeProjectRuntime,
  supervisor = null,
  enqueueBatch = enqueueImageRevisionBatch,
  readQueue = readImageRevisionQueue,
  readProgress = readImageRevisionProgress,
  makeBatchId = createRevisionBatchId,
  identifyProjectRoot = identifyCanonicalProjectRoot,
  preparePromptRedraw = async () => {
    throw new Error('Prompt 重绘 SDK 准备器不可用');
  },
  settlePreparation = settlePromptRedrawPreparation,
  retryPreparations = retryFailedPromptRedrawPreparations,
  withCreationAdmission = async (_projectId, operation) => operation(),
  galleryConcurrency = 3,
  getGalleryConcurrency = async () => galleryConcurrency,
  productionCoordinatorEnabled = false
} = {}) {
  if (!galleryService || typeof galleryService.getRevisionSources !== 'function') {
    throw new TypeError('galleryService.getRevisionSources is required');
  }
  if (revisionReferenceStore !== null
    && typeof revisionReferenceStore?.findSources !== 'function') {
    throw new TypeError('revisionReferenceStore.findSources must be a function');
  }
  if (typeof resolveProjectRoot !== 'function') {
    throw new TypeError('resolveProjectRoot is required');
  }
  if (typeof materializeProjectRuntime !== 'function') {
    throw new TypeError('materializeProjectRuntime is required');
  }
  if (typeof identifyProjectRoot !== 'function') {
    throw new TypeError('identifyProjectRoot is required');
  }
  if (typeof preparePromptRedraw !== 'function' || typeof settlePreparation !== 'function'
    || typeof retryPreparations !== 'function'
    || !Number.isInteger(galleryConcurrency) || galleryConcurrency < 1 || galleryConcurrency > 4) {
    throw new TypeError('Prompt 重绘准备依赖或图库并发设置无效');
  }
  if (typeof getGalleryConcurrency !== 'function'
    || typeof withCreationAdmission !== 'function') {
    throw new TypeError('Gallery concurrency and creation admission must be functions');
  }
  if (typeof productionCoordinatorEnabled !== 'boolean') {
    throw new TypeError('productionCoordinatorEnabled must be boolean');
  }
  if (supervisor && (
    typeof supervisor.listBatches !== 'function'
    || typeof supervisor.getBatch !== 'function'
    || typeof supervisor.requestRedispatch !== 'function'
  )) {
    throw new TypeError('supervisor must expose listBatches, getBatch, and requestRedispatch');
  }

  const resolveRoot = async (projectId) => {
    const resolved = rootPathFromResolution(await resolveProjectRoot(projectId));
    let identified;
    try {
      identified = await identifyProjectRoot(resolved);
    } catch (error) {
      fail('REVISION_PROJECT_UNAVAILABLE', '返修项目根不可用', { status: 503, cause: error });
    }
    if (
      !identified
      || typeof identified.projectRoot !== 'string'
      || !path.isAbsolute(identified.projectRoot)
      || typeof identified.rootIdentity !== 'string'
      || !identified.rootIdentity
    ) {
      fail('REVISION_PROJECT_UNAVAILABLE', '返修项目根不可用', { status: 503 });
    }
    return identified;
  };

  const preparationScheduler = createProjectPreparationScheduler();
  const concurrencyFor = async (projectId) => {
    const value = await getGalleryConcurrency({ projectId });
    if (!Number.isInteger(value) || value < 1 || value > 4) {
      fail('REVISION_CONCURRENCY_INVALID', '图库任务并发配置无效', { status: 503 });
    }
    return value;
  };
  const scheduledPreparationIds = new Set();
  const activePreparationCounts = new Map();
  let preparationRecovery = null;
  const schedulePromptRedrawItem = ({ id, project, item, concurrency }) => {
    const scheduleKey = `${id}\0${project.rootIdentity}\0${item.imageId}`;
    if (scheduledPreparationIds.has(scheduleKey)) return;
    const batchScheduleKey = `${id}\0${project.rootIdentity}\0${item.batchId}`;
    scheduledPreparationIds.add(scheduleKey);
    activePreparationCounts.set(batchScheduleKey, (activePreparationCounts.get(batchScheduleKey) ?? 0) + 1);
    void preparationScheduler.schedule({ projectId: id, concurrency, run: async () => {
      try {
        const prepared = await preparePromptRedraw({
          projectId: id,
          projectRoot: project.projectRoot,
          item,
          source: {
            sourcePath: item.sourcePath,
            prompt: item.basePrompt,
            promptSource: item.promptRedraw.sourcePromptSource
          },
          instruction: item.revisionInstruction,
          supplementaryReferences: item.promptRedraw.referenceSnapshots
        });
        await settlePreparation({
          skillRoot: project.projectRoot,
          imageId: item.imageId,
          expectedProjectRootIdentity: project.rootIdentity,
          expectedInputFingerprint: item.inputFingerprint,
          result: prepared
        });
      } catch (error) {
        await settlePreparation({
          skillRoot: project.projectRoot,
          imageId: item.imageId,
          expectedProjectRootIdentity: project.rootIdentity,
          expectedInputFingerprint: item.inputFingerprint,
          error
        }).catch(() => {});
      } finally {
        scheduledPreparationIds.delete(scheduleKey);
        const remaining = (activePreparationCounts.get(batchScheduleKey) ?? 1) - 1;
        if (remaining > 0) activePreparationCounts.set(batchScheduleKey, remaining);
        else {
          activePreparationCounts.delete(batchScheduleKey);
          preparationRecovery?.invalidate({
            projectId: id,
            batchId: item.batchId,
            rootIdentity: project.rootIdentity
          });
        }
      }
    } });
  };

  const schedulePreparingQueueItems = async ({ id, project, queue, batchIds }) => {
    const items = queue.items.filter((item) => (
      item.operation === 'prompt_redraw'
      && item.preparation?.status === 'preparing'
      && batchIds.has(item.batchId)
    ));
    if (!items.length) return;
    const configuredConcurrency = await concurrencyFor(id);
    for (const item of items) {
      schedulePromptRedrawItem({ id, project, item, concurrency: configuredConcurrency });
    }
  };

  preparationRecovery = createPromptPreparationRecovery({
    resolveProject: resolveRoot,
    readQueue: (project) => readQueue(getImageRevisionPaths(project.projectRoot)),
    scheduleItems: ({ projectId, project, queue, batchIds }) => (
      schedulePreparingQueueItems({ id: projectId, project, queue, batchIds })
    )
  });

  const resolveSelection = async ({ projectId, imageIds }) => {
    const id = requireProjectId(projectId);
    const selectedImageIds = requireImageIds(imageIds);
    await materializeProjectRuntime({ projectId: id });
    const [project, sources] = await Promise.all([
      resolveRoot(id),
      galleryService.getRevisionSources({ projectId: id, imageIds: selectedImageIds })
    ]);
    if (
      !Array.isArray(sources)
      || sources.length !== selectedImageIds.length
      || sources.some((source, index) => (
        source.imageId !== selectedImageIds[index]
        || !samePath(source.projectRoot, project.projectRoot)
        || typeof source.rootIdentity !== 'string'
        || !source.rootIdentity
        || source.rootIdentity !== project.rootIdentity
      ))
    ) {
      fail('REVISION_SOURCE_MISMATCH', '所选图片与当前项目不一致', { status: 409 });
    }
    return { id, selectedImageIds, project, sources };
  };

  const createBatchUnadmitted = async ({
    projectId,
    imageIds,
    instruction,
    mode,
    referenceIds,
    requestId = null
  } = {}) => {
    if (requestId !== null
      && (typeof requestId !== 'string' || !REVISION_REQUEST_ID_PATTERN.test(requestId))) {
      fail('INVALID_REVISION_REQUEST_ID', '图库返修请求编号无效', { status: 400 });
    }
    const revisionInstruction = requireInstruction(instruction);
    const revisionMode = requireRevisionMode(mode);
    const selectedReferenceIds = requireReferenceIds(referenceIds, revisionMode);
    const id = requireProjectId(projectId);
    const selectedImageIds = requireImageIds(imageIds);
    await materializeProjectRuntime({ projectId: id });
    const project = await resolveRoot(id);
    const configuredConcurrency = await concurrencyFor(id);
    const batchId = requestId ? `rev-batch-${requestId}` : makeBatchId();
    if (requestId) {
      const queue = await readQueue(project.projectRoot);
      const existing = queue.items.filter((item) => item.batchId === batchId);
      if (existing.length) {
        if (!matchesDurableReplayRequest(existing, {
          selectedImageIds,
          selectedReferenceIds,
          revisionInstruction,
          revisionMode,
          rootIdentity: project.rootIdentity
        })) {
          fail('REVISION_REQUEST_CONFLICT', '同一图库返修请求编号已用于不同参数', {
            status: 409
          });
        }
        if (revisionMode === 'prompt_redraw') {
          for (const item of existing) {
            if (item.preparation?.status !== 'preparing') continue;
            schedulePromptRedrawItem({ id, project, item, concurrency: configuredConcurrency });
          }
        }
        return {
          version: revisionMode === 'prompt_redraw' ? 2 : 1,
          projectId: id,
          batchId,
          status: revisionMode === 'prompt_redraw' ? 'preparing' : 'queued',
          imageIds: existing.map((item) => item.imageId),
          concurrency: configuredConcurrency,
          ...(revisionMode === 'prompt_redraw' ? { mode: revisionMode } : {})
        };
      }
    }
    const sources = await galleryService.getRevisionSources({
      projectId: id,
      imageIds: selectedImageIds
    });
    if (
      !Array.isArray(sources)
      || sources.length !== selectedImageIds.length
      || sources.some((source, index) => (
        source.imageId !== selectedImageIds[index]
        || !samePath(source.projectRoot, project.projectRoot)
        || typeof source.rootIdentity !== 'string'
        || !source.rootIdentity
        || source.rootIdentity !== project.rootIdentity
      ))
    ) {
      fail('REVISION_SOURCE_MISMATCH', '所选图片与当前项目不一致', { status: 409 });
    }
    if (selectedReferenceIds.some((referenceId) => selectedImageIds.includes(referenceId))) {
      fail('INVALID_REVISION_REFERENCES', '历史源图只能用于 SDK 分析，不能同时作为 Prompt 重绘的补充参考图');
    }
    const uploadedReferences = selectedReferenceIds.length && revisionReferenceStore
      ? await revisionReferenceStore.findSources({ projectId: id, referenceIds: selectedReferenceIds })
      : new Map();
    const galleryReferenceIds = selectedReferenceIds.filter((referenceId) => (
      !uploadedReferences.has(referenceId)
    ));
    const galleryReferences = galleryReferenceIds.length
      ? await galleryService.getRevisionSources({ projectId: id, imageIds: galleryReferenceIds })
      : [];
    const referencesById = new Map([
      ...uploadedReferences,
      ...galleryReferences.map((reference) => [reference.imageId, reference])
    ]);
    const supplementaryReferences = selectedReferenceIds.map((referenceId) => referencesById.get(referenceId));
    if (
      !Array.isArray(supplementaryReferences)
      || supplementaryReferences.length !== selectedReferenceIds.length
      || supplementaryReferences.some((source, index) => (
        source.imageId !== selectedReferenceIds[index]
        || !samePath(source.projectRoot, project.projectRoot)
        || source.rootIdentity !== project.rootIdentity
      ))
    ) {
      fail('REVISION_REFERENCE_MISMATCH', '补充参考图与当前项目不一致', { status: 409 });
    }
    if (supplementaryReferences.some((reference) => (
      sources.some((source) => source.sha256 === reference.sha256)
    ))) {
      fail('INVALID_REVISION_REFERENCES', '历史源图只能用于 SDK 分析，不能作为 Prompt 重绘的补充参考图');
    }
    const requests = sources.map((source) => ({
      assetKey: source.assetKey,
      assetId: source.assetId,
      assetName: source.assetName,
      assetType: source.assetType,
      parentImageId: source.imageId,
      sourcePath: source.sourcePath,
      sourceSha256: source.sha256,
      sourceSize: source.size,
      projectRootIdentity: source.rootIdentity,
      basePrompt: source.prompt ?? '',
      revisionInstruction,
      ...(revisionMode === 'prompt_redraw' ? {
        operation: 'prompt_redraw',
        // These immutable snapshots are an SDK-analysis input.  They are
        // deliberately separate from ImageGen's direct reference list.
        promptRedraw: {
          sourceImageId: source.imageId,
          sourcePromptSource: source.promptSource ?? 'unavailable',
          referenceSnapshots: supplementaryReferences.map((reference) => ({
            imageId: reference.imageId,
            sourcePath: reference.sourcePath,
            sha256: reference.sha256,
            size: reference.size
          }))
        }
      } : source.derivation ? {
        operation: 'derivation_revision',
        presetSnapshot: {
          id: source.derivation.presetId,
          version: source.derivation.presetVersion,
          title: source.derivation.presetTitle
        }
      } : {})
    }));
    const findExisting = async () => {
      if (!requestId) return null;
      const queue = await readQueue(project.projectRoot);
      const existing = queue.items.filter((item) => item.batchId === batchId);
      if (!existing.length) return null;
      if (existing.length !== requests.length
        || !existing.every((item, index) => matchesRevisionRequest(item, requests[index]))) {
        fail('REVISION_REQUEST_CONFLICT', '同一图库返修请求编号已用于不同参数', {
          status: 409
        });
      }
      return existing;
    };
    let enqueued;
    try {
      const existing = await findExisting();
      enqueued = existing
        ? { batchId, items: existing, reused: true }
        : await enqueueBatch({ skillRoot: project.projectRoot, batchId, requests });
    } catch (error) {
      if (error instanceof GalleryRevisionServiceError) throw error;
      const raced = await findExisting().catch((recoveryError) => {
        if (recoveryError instanceof GalleryRevisionServiceError) throw recoveryError;
        return null;
      });
      if (raced) {
        enqueued = { batchId, items: raced, reused: true };
      } else if (error?.code === 'REVISION_SOURCE_CHANGED') {
        fail('REVISION_SOURCE_CHANGED', '返修源图在选择与入队之间发生变化', {
          status: 409,
          cause: error
        });
      } else {
        fail('REVISION_QUEUE_UNAVAILABLE', '返修批次写入失败', { status: 503, cause: error });
      }
    }
    const childImageIds = enqueued?.items?.map((item) => item.imageId);
    if (
      enqueued?.batchId !== batchId
      || !Array.isArray(childImageIds)
      || childImageIds.length !== selectedImageIds.length
    ) {
      fail('REVISION_QUEUE_INVALID', '返修批次回执无效', { status: 500 });
    }
    if (revisionMode === 'prompt_redraw') {
      for (const item of enqueued.items) {
        if (enqueued.reused && item.preparation?.status !== 'preparing') continue;
        schedulePromptRedrawItem({ id, project, item, concurrency: configuredConcurrency });
      }
    }
    return {
      version: revisionMode === 'prompt_redraw' ? 2 : 1,
      projectId: id,
      batchId,
      status: revisionMode === 'prompt_redraw' ? 'preparing' : 'queued',
      imageIds: childImageIds,
      concurrency: configuredConcurrency,
      ...(revisionMode === 'prompt_redraw' ? { mode: revisionMode } : {})
    };
  };

  const createBatch = (request = {}) => {
    const projectId = requireProjectId(request.projectId);
    return withCreationAdmission(projectId, () => createBatchUnadmitted(request));
  };

  const derivations = createGalleryDerivationOperations({
    assertProjectId: requireProjectId,
    resolveSelection,
    enqueueBatch,
    readQueue: (projectRoot) => readQueue(getImageRevisionPaths(projectRoot)),
    makeBatchId,
    fail
  });
  const createDerivation = (request = {}) => {
    const projectId = requireProjectId(request.projectId);
    return withCreationAdmission(projectId, () => derivations.createDerivation(request));
  };

  const getBatchStatus = async ({ projectId, batchId } = {}) => {
    const id = requireProjectId(projectId);
    const batch = requireBatchId(batchId);
    if (supervisor) {
      const status = await supervisor.getBatch({ projectId: id, batchId: batch });
      await preparationRecovery.resume({ projectId: id, statuses: [status] });
      return status;
    }
    const project = await resolveRoot(id);
    const paths = getImageRevisionPaths(project.projectRoot);
    let queue;
    let progress;
    try {
      [queue, progress] = await Promise.all([readQueue(paths), readProgress(paths)]);
    } catch (error) {
      fail('REVISION_QUEUE_UNAVAILABLE', '返修批次状态暂时不可用', {
        status: 503,
        cause: error
      });
    }
    const selection = selectImageRevisionJob({ queue, progress, batchId: batch });
    await schedulePreparingQueueItems({
      id,
      project,
      queue,
      batchIds: new Set([batch])
    });
    return Object.freeze(batchState({ projectId: id, batchId: batch, selection }));
  };

  const listBatchStatuses = async ({ projectId } = {}) => {
    if (!supervisor) fail('REVISION_SUPERVISOR_UNAVAILABLE', '返修批次列表暂时不可用', { status: 503 });
    const id = requireProjectId(projectId);
    const result = await supervisor.listBatches({ projectId: id });
    await preparationRecovery.resume({
      projectId: id,
      statuses: result.batches,
      completeSnapshot: true
    });
    return result;
  };

  const retryPreparation = async ({ projectId, batchId } = {}) => {
    const id = requireProjectId(projectId);
    const batch = requireBatchId(batchId);
    const project = await resolveRoot(id);
    const configuredConcurrency = await concurrencyFor(id);
    let retried;
    try {
      retried = await retryPreparations({ skillRoot: project.projectRoot, batchId: batch });
    } catch (error) {
      fail('REVISION_PREPARATION_RETRY_FAILED', 'Prompt 重绘重新准备失败', { status: 503, cause: error });
    }
    if (!retried.items.length) {
      fail('REVISION_PREPARATION_NOT_RETRYABLE', '该批次没有准备失败的 Prompt 重绘项目', { status: 409 });
    }
    for (const item of retried.items) {
      schedulePromptRedrawItem({ id, project, item, concurrency: configuredConcurrency });
    }
    return {
      version: 1, projectId: id, batchId: batch, restarted: retried.items.length
    };
  };

  const redispatchBatch = async ({ projectId, batchId } = {}) => {
    if (!supervisor) fail('REVISION_SUPERVISOR_UNAVAILABLE', '返修批次重派暂时不可用', { status: 503 });
    return supervisor.requestRedispatch({ projectId, batchId });
  };

  // Explicit recovery is owned by the service, not by a potentially dead
  // worker.  It revokes the live claim before re-dispatch so a late receipt
  // cannot create an unexpected gallery version.
  const recoverBatch = async ({ projectId, batchId } = {}) => {
    if (productionCoordinatorEnabled) {
      fail(
        'LEGACY_GALLERY_RECOVERY_DISABLED',
        '图库恢复已由统一 RecoveryPort 接管；旧 nonce-only 恢复入口已安全阻断',
        { status: 409 }
      );
    }
    if (!supervisor) fail('REVISION_SUPERVISOR_UNAVAILABLE', '返修批次恢复服务暂时不可用', { status: 503 });
    const id = requireProjectId(projectId);
    const batch = requireBatchId(batchId);
    const project = await resolveRoot(id);
    let recovery;
    try {
      recovery = await recoverPooledImageRevisionBatch({ root: project.projectRoot, batchId: batch });
    } catch (error) {
      fail('REVISION_WORKER_RECOVERY_FAILED', '未能安全回收卡住的图库会话', { status: 503, cause: error });
    }
    if (recovery.pending?.length) {
      // Keep the original claim and ticket alive while the service-level
      // recovery scheduler waits for the Codex JSONL/image cache to flush.
      // A manual recheck must never revoke a recoverable claim merely because
      // its Prompt evidence is not visible yet.
      return supervisor.getBatch({ projectId: id, batchId: batch });
    }
    if (recovery.revoked.length + (recovery.completed?.length ?? 0) < 1) {
      fail('REVISION_WORKER_RECOVERY_NOT_REQUIRED', '当前批次没有可回收的活动图库 claim', { status: 409 });
    }
    try {
      const afterRevocation = await supervisor.getBatch({ projectId: id, batchId: batch });
      if (recovery.revoked.length > 0 && afterRevocation.canRedispatch) {
        await supervisor.requestRedispatch({ projectId: id, batchId: batch });
      }
      return supervisor.getBatch({ projectId: id, batchId: batch });
    } catch (error) {
      fail('REVISION_WORKER_RECOVERY_FAILED', '图库 claim 已作废，但未能重新派发该批次', { status: 503, cause: error });
    }
  };

  return Object.freeze({
    createBatch,
    createDerivation,
    listDerivationPresets: derivations.listDerivationPresets,
    getBatchStatus,
    listBatchStatuses,
    retryPreparation,
    redispatchBatch,
    recoverBatch
  });
}
