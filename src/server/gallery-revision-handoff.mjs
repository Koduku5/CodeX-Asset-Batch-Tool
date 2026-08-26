import {
  GALLERY_REVISION_HANDOFF_VERSION,
  GalleryRevisionHandoffError,
  createGalleryRevisionDispatchTicket,
  failGalleryRevisionHandoff
} from './gallery-revision-handoff/contracts.mjs';
import { enqueueManagedImagegenDispatch } from '../../engine/scripts/lib/managed-imagegen-sessions.mjs';

export { GALLERY_REVISION_HANDOFF_VERSION, GalleryRevisionHandoffError };

export function createGalleryRevisionHandoffService({
  resolveNativeWorkerContext,
  beginDispatch,
  getBatchStatus = null,
  galleryConcurrency = 3
} = {}) {
  if (typeof resolveNativeWorkerContext !== 'function') {
    throw new TypeError('resolveNativeWorkerContext must be a function');
  }
  if (typeof beginDispatch !== 'function' && typeof getBatchStatus !== 'function') {
    throw new TypeError('beginDispatch must be a function');
  }
  if (!Number.isInteger(galleryConcurrency) || galleryConcurrency < 1 || galleryConcurrency > 4) {
    throw new TypeError('galleryConcurrency must be an integer from 1 to 4');
  }

  const createNativeBridgeHandoff = async ({ projectId, batchId } = {}) => {
    const context = await resolveNativeWorkerContext({ projectId });
    if (!context || context.projectId !== projectId || !context.workingDirectory) {
      failGalleryRevisionHandoff(
        'REVISION_HANDOFF_CONTEXT_INVALID',
        '返修交接项目上下文无效',
        { status: 500 }
      );
    }
    const status = beginDispatch
      ? await beginDispatch({ projectId, batchId })
      : await getBatchStatus({ projectId, batchId });
    if (!status || status.projectId !== projectId || status.batchId !== batchId) {
      failGalleryRevisionHandoff(
        'REVISION_BATCH_STATUS_INVALID',
        '返修批次状态与当前项目不一致',
        { status: 500 }
      );
    }
    const accepted = beginDispatch
      ? ['dispatched', 'active'].includes(status.status)
      : status.status === 'ready';
    const availableItems = Number.isSafeInteger(status.pending)
      && Number.isSafeInteger(status.active ?? 0)
      ? status.pending + (status.active ?? 0)
      : -1;
    if (!accepted || availableItems < 1) {
      const message = ['complete', 'review'].includes(status.status)
        ? '返修批次已经完成'
        : status.status === 'active'
          ? '返修批次已经在执行'
          : status.message || '返修批次当前不可派发';
      failGalleryRevisionHandoff('REVISION_BATCH_NOT_READY', message);
    }
    const handoff = await createGalleryRevisionDispatchTicket({
      projectId,
      projectName: context.projectName,
      batchId,
      projectRoot: context.projectRoot,
      softwareScriptsRoot: context.softwareScriptsRoot,
      resume: status.resume === true,
      batchKind: status.kind,
      concurrency: status.concurrency?.configured ?? galleryConcurrency,
      workerCount: Math.max(1, Math.min(
        status.concurrency?.effective ?? galleryConcurrency,
        availableItems
      )),
      dispatchAttemptId: status.dispatchAttemptId
    });
    const managedDelivery = await enqueueManagedImagegenDispatch({
      projectRoot: context.projectRoot,
      projectId,
      lane: handoff.ticket.lane,
      poolGeneration: handoff.ticket.poolGeneration,
      executionId: handoff.ticket.executionId,
      batchId,
      dispatchAttemptId: handoff.ticket.dispatchAttemptId,
      ticketPath: handoff.ticketPath
    });
    return Object.freeze({
      handoffText: handoff.handoffText,
      workingDirectory: context.workingDirectory,
      lane: handoff.ticket.lane,
      dispatchAttemptId: handoff.ticket.dispatchAttemptId,
      dispatchMode: managedDelivery.enqueued
        ? 'managed-controller-mailbox'
        : 'codex-desktop-task'
    });
  };

  return Object.freeze({ createNativeBridgeHandoff });
}
