import path from 'node:path';

import {
  MAX_IMAGE_REVISION_BATCH_ITEMS,
  MAX_REVISION_INSTRUCTION_CHARS,
  REVISION_BATCH_ID_PATTERN,
  createRevisionBatchId
} from '../../engine/scripts/lib/image-revision/constants.mjs';
import { selectImageRevisionJob } from '../../engine/scripts/lib/image-revision/job-selection.mjs';
import { getImageRevisionPaths } from '../../engine/scripts/lib/image-revision/paths.mjs';
import { readImageRevisionProgress } from '../../engine/scripts/lib/image-revision/progress-contracts.mjs';
import {
  enqueueImageRevisionBatch,
  readImageRevisionQueue
} from '../../engine/scripts/lib/image-revision/queue-store.mjs';
import { createGalleryDerivationOperations } from './gallery-derivation-operations.mjs';
import { identifyCanonicalProjectRoot } from './gallery/path-safety.mjs';

const PROJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;

export class GalleryRevisionServiceError extends Error {
  constructor(code, message, { status = 400, cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'GalleryRevisionServiceError';
    this.code = code;
    this.status = status;
  }
}

const fail = (code, message, options) => {
  throw new GalleryRevisionServiceError(code, message, options);
};

const requireProjectId = (value) => {
  if (typeof value !== 'string' || !PROJECT_ID_PATTERN.test(value)) {
    fail('INVALID_PROJECT_ID', '项目编号格式无效');
  }
  return value;
};

const requireBatchId = (value) => {
  if (typeof value !== 'string' || !REVISION_BATCH_ID_PATTERN.test(value)) {
    fail('INVALID_REVISION_BATCH_ID', '返修批次编号格式无效');
  }
  return value;
};

const requireInstruction = (value) => {
  if (
    typeof value !== 'string'
    || !value.trim()
    || value.length > MAX_REVISION_INSTRUCTION_CHARS
    || value.includes('\0')
  ) {
    fail(
      'INVALID_REVISION_INSTRUCTION',
      `返修意见必须为 1 至 ${MAX_REVISION_INSTRUCTION_CHARS} 个字符`
    );
  }
  return value.trim();
};

const requireImageIds = (value) => {
  if (
    !Array.isArray(value)
    || value.length < 1
    || value.length > MAX_IMAGE_REVISION_BATCH_ITEMS
  ) {
    fail(
      'INVALID_GALLERY_SELECTION',
      `单次返修必须选择 1 至 ${MAX_IMAGE_REVISION_BATCH_ITEMS} 张图片`
    );
  }
  if (new Set(value).size !== value.length) {
    fail('INVALID_GALLERY_SELECTION', '返修图片选择不得重复');
  }
  return [...value];
};

const rootPathFromResolution = (resolution) => {
  const value = typeof resolution === 'string' ? resolution : resolution?.rootPath;
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')) {
    fail('REVISION_PROJECT_UNAVAILABLE', '返修项目根不可用', { status: 503 });
  }
  return path.resolve(value);
};

const samePath = (left, right) => {
  const normalizedLeft = path.resolve(left);
  const normalizedRight = path.resolve(right);
  return process.platform === 'win32'
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
};

const batchState = ({ projectId, batchId, selection }) => {
  const { active, selected, summary } = selection;
  const pending = summary.pending + summary.retryableFailed;
  if (summary.total < 1) {
    fail('REVISION_BATCH_NOT_FOUND', '返修批次不存在', { status: 404 });
  }
  if (active) {
    const ownsActive = active.item.batchId === batchId;
    return {
      version: 1,
      projectId,
      batchId,
      status: ownsActive ? 'active' : 'blocked',
      pending,
      completed: summary.completed,
      failed: summary.failedAfterRetry,
      total: summary.total,
      message: ownsActive ? '返修批次正在执行' : '另一个返修批次正在执行'
    };
  }
  if (summary.completed === summary.total) {
    return {
      version: 1,
      projectId,
      batchId,
      status: 'complete',
      pending: 0,
      completed: summary.completed,
      failed: 0,
      total: summary.total,
      message: '返修批次已经完成'
    };
  }
  if (selected) {
    return {
      version: 1,
      projectId,
      batchId,
      status: 'ready',
      pending,
      completed: summary.completed,
      failed: summary.failedAfterRetry,
      total: summary.total,
      message: ''
    };
  }
  return {
    version: 1,
    projectId,
    batchId,
    status: 'blocked',
    pending: 0,
    completed: summary.completed,
    failed: summary.failedAfterRetry,
    total: summary.total,
    message: '返修批次已达到重试上限，需要人工处理'
  };
};

export function createGalleryRevisionService({
  galleryService,
  resolveProjectRoot,
  materializeProjectRuntime,
  supervisor = null,
  enqueueBatch = enqueueImageRevisionBatch,
  readQueue = readImageRevisionQueue,
  readProgress = readImageRevisionProgress,
  makeBatchId = createRevisionBatchId,
  identifyProjectRoot = identifyCanonicalProjectRoot
} = {}) {
  if (!galleryService || typeof galleryService.getRevisionSources !== 'function') {
    throw new TypeError('galleryService.getRevisionSources is required');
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

  const createBatch = async ({ projectId, imageIds, instruction } = {}) => {
    const revisionInstruction = requireInstruction(instruction);
    const { id, selectedImageIds, project, sources } = await resolveSelection({ projectId, imageIds });
    const batchId = makeBatchId();
    let enqueued;
    try {
      enqueued = await enqueueBatch({
        skillRoot: project.projectRoot,
        batchId,
        requests: sources.map((source) => ({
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
          ...(source.derivation ? {
            operation: 'derivation_revision',
            presetSnapshot: {
              id: source.derivation.presetId,
              version: source.derivation.presetVersion,
              title: source.derivation.presetTitle
            }
          } : {})
        }))
      });
    } catch (error) {
      if (error instanceof GalleryRevisionServiceError) throw error;
      if (error?.code === 'REVISION_SOURCE_CHANGED') {
        fail('REVISION_SOURCE_CHANGED', '返修源图在选择与入队之间发生变化', {
          status: 409,
          cause: error
        });
      }
      fail('REVISION_QUEUE_UNAVAILABLE', '返修批次写入失败', { status: 503, cause: error });
    }
    const childImageIds = enqueued?.items?.map((item) => item.imageId);
    if (
      enqueued?.batchId !== batchId
      || !Array.isArray(childImageIds)
      || childImageIds.length !== selectedImageIds.length
    ) {
      fail('REVISION_QUEUE_INVALID', '返修批次回执无效', { status: 500 });
    }
    return {
      version: 1,
      projectId: id,
      batchId,
      status: 'queued',
      imageIds: childImageIds
    };
  };

  const derivations = createGalleryDerivationOperations({
    assertProjectId: requireProjectId,
    resolveSelection,
    enqueueBatch,
    makeBatchId,
    fail
  });

  const getBatchStatus = async ({ projectId, batchId } = {}) => {
    if (supervisor) return supervisor.getBatch({ projectId, batchId });
    const id = requireProjectId(projectId);
    const batch = requireBatchId(batchId);
    const { projectRoot } = await resolveRoot(id);
    const paths = getImageRevisionPaths(projectRoot);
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
    return Object.freeze(batchState({ projectId: id, batchId: batch, selection }));
  };

  const listBatchStatuses = async ({ projectId } = {}) => {
    if (!supervisor) fail('REVISION_SUPERVISOR_UNAVAILABLE', '返修批次列表暂时不可用', { status: 503 });
    return supervisor.listBatches({ projectId });
  };

  const redispatchBatch = async ({ projectId, batchId } = {}) => {
    if (!supervisor) fail('REVISION_SUPERVISOR_UNAVAILABLE', '返修批次重派暂时不可用', { status: 503 });
    return supervisor.requestRedispatch({ projectId, batchId });
  };

  return Object.freeze({
    createBatch,
    createDerivation: derivations.createDerivation,
    listDerivationPresets: derivations.listDerivationPresets,
    getBatchStatus,
    listBatchStatuses,
    redispatchBatch
  });
}
