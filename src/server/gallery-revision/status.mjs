import { selectImageRevisionJob } from '../../../engine/scripts/lib/image-revision/job-selection.mjs';
import { getImageRevisionPaths } from '../../../engine/scripts/lib/image-revision/paths.mjs';
import { batchState, fail, requireBatchId, requireProjectId } from './contracts.mjs';

export function createGalleryRevisionStatus({ supervisor, resolveRoot, readQueue, readProgress,
  preparationRecovery, schedulePreparingQueueItems }) {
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
      fail('REVISION_QUEUE_UNAVAILABLE', '返修批次状态暂时不可用', { status: 503, cause: error });
    }
    const selection = selectImageRevisionJob({ queue, progress, batchId: batch });
    await schedulePreparingQueueItems({ id, project, queue, batchIds: new Set([batch]) });
    return Object.freeze(batchState({ projectId: id, batchId: batch, selection }));
  };
  const listBatchStatuses = async ({ projectId } = {}) => {
    if (!supervisor) fail('REVISION_SUPERVISOR_UNAVAILABLE', '返修批次列表暂时不可用', { status: 503 });
    const id = requireProjectId(projectId);
    // The supervisor already holds the demand snapshot. Filter there so the
    // existing status-polling path does not acquire a second root/queue snapshot.
    const result = await supervisor.listBatches({ projectId: id, includeDerivationDemands: false });
    await preparationRecovery.resume({ projectId: id, statuses: result.batches, completeSnapshot: true });
    return result;
  };
  return { getBatchStatus, listBatchStatuses };
}
