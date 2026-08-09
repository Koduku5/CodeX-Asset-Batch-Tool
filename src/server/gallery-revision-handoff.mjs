import {
  GALLERY_REVISION_HANDOFF_VERSION,
  GalleryRevisionHandoffError,
  failGalleryRevisionHandoff,
  makeGalleryRevisionHandoffText
} from './gallery-revision-handoff/contracts.mjs';

export { GALLERY_REVISION_HANDOFF_VERSION, GalleryRevisionHandoffError };

export function createGalleryRevisionHandoffService({
  resolveNativeWorkerContext,
  getBatchStatus
} = {}) {
  if (typeof resolveNativeWorkerContext !== 'function') {
    throw new TypeError('resolveNativeWorkerContext must be a function');
  }
  if (typeof getBatchStatus !== 'function') {
    throw new TypeError('getBatchStatus must be a function');
  }

  const createNativeBridgeHandoffText = async ({ projectId, batchId } = {}) => {
    let status;
    try {
      status = await getBatchStatus({ projectId, batchId });
    } catch (error) {
      if (error instanceof GalleryRevisionHandoffError) throw error;
      throw error;
    }
    if (!status || status.projectId !== projectId || status.batchId !== batchId) {
      failGalleryRevisionHandoff(
        'REVISION_BATCH_STATUS_INVALID',
        '返修批次状态与当前项目不一致',
        { status: 500 }
      );
    }
    if (status.status !== 'ready' || !Number.isSafeInteger(status.pending) || status.pending < 1) {
      const message = status.status === 'complete'
        ? '返修批次已经完成'
        : status.status === 'active'
          ? '返修批次已经在执行'
          : status.message || '返修批次当前不可派发';
      failGalleryRevisionHandoff('REVISION_BATCH_NOT_READY', message);
    }

    const context = await resolveNativeWorkerContext({ projectId });
    if (!context || context.projectId !== projectId) {
      failGalleryRevisionHandoff(
        'REVISION_HANDOFF_CONTEXT_INVALID',
        '返修交接项目上下文无效',
        { status: 500 }
      );
    }
    return makeGalleryRevisionHandoffText({
      projectId,
      batchId,
      projectRoot: context.projectRoot,
      builtinImagegenSkillPath: context.builtinImagegenSkillPath
    });
  };

  return Object.freeze({ createNativeBridgeHandoffText });
}

