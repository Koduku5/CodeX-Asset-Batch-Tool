import { getImageRevisionPaths } from '../../engine/scripts/lib/image-revision/paths.mjs';
import { IMAGE_GROUP_ID_PATTERN, makeDerivedImageGroupId } from './gallery/service-contracts.mjs';

export function createDerivedGroupRevisionOperation({
  createBatch,
  fail,
  galleryService,
  materializeProjectRuntime,
  readQueue,
  requestIdPattern,
  requireImageIds,
  requireProjectId,
  resolveProject,
  withCreationAdmission
}) {
  return (request = {}) => {
    const projectId = requireProjectId(request.projectId);
    return withCreationAdmission(projectId, async () => {
      if (typeof request.groupId !== 'string' || !IMAGE_GROUP_ID_PATTERN.test(request.groupId)) {
        fail('INVALID_GALLERY_GROUP_ID', '图片组编号无效', { status: 400 });
      }
      const [sourceImageId] = requireImageIds([request.imageId]);
      if (typeof request.requestId !== 'string' || !requestIdPattern.test(request.requestId)) {
        fail('INVALID_REVISION_REQUEST_ID', '图库返修请求编号无效', { status: 400 });
      }
      const batchId = `rev-batch-${request.requestId}`;
      await materializeProjectRuntime({ projectId });
      const project = await resolveProject(projectId);
      let persistedItems;
      try {
        const queue = await readQueue(getImageRevisionPaths(project.projectRoot));
        persistedItems = queue.items.filter((item) => item.batchId === batchId);
      } catch (error) {
        fail('REVISION_QUEUE_UNAVAILABLE', '返修批次状态暂时不可用', {
          status: 503,
          cause: error
        });
      }
      if (persistedItems.length) {
        const persistedTargetGroups = new Set(persistedItems.map((item) => (
          item.imageOwner?.productId ?? (item.outputPurpose && item.outputPurpose !== 'primary'
            ? makeDerivedImageGroupId(item.assetKey, item.outputPurpose)
            : null)
        )));
        if (persistedTargetGroups.size !== 1
          || !persistedTargetGroups.has(request.groupId)) {
          fail(
            'DERIVED_GROUP_REVISION_REQUEST_CONFLICT',
            '同一衍生图组返修请求编号已绑定其他图片组',
            { status: 409 }
          );
        }
        const batch = await createBatch({
          projectId,
          imageIds: [sourceImageId],
          instruction: request.instruction,
          requestId: request.requestId
        });
        return Object.freeze({
          ...batch,
          version: 2,
          groupId: request.groupId,
          purpose: persistedItems[0].outputPurpose,
          sourceImageId
        });
      }
      if (typeof galleryService.getImageGroup !== 'function') {
        fail('GALLERY_GROUP_SERVICE_UNAVAILABLE', '图片组服务暂时不可用', { status: 503 });
      }
      const group = await galleryService.getImageGroup({
        projectId,
        groupId: request.groupId
      });
      if (group.groupType !== 'derived' || group.purpose === 'primary') {
        fail('DERIVED_GROUP_REQUIRED', '衍生返修只能在衍生图组内执行', { status: 409 });
      }
      const versions = [group.currentVersion, ...(group.historyVersions ?? [])];
      if (!versions.some((version) => version.imageId === sourceImageId
        && version.groupId === request.groupId)) {
        fail('DERIVED_GROUP_SOURCE_MISMATCH', '衍生返修源版本不属于目标图片组', {
          status: 409
        });
      }
      const batch = await createBatch({
        projectId,
        imageIds: [sourceImageId],
        instruction: request.instruction,
        requestId: request.requestId
      });
      return Object.freeze({
        ...batch,
        version: 2,
        groupId: request.groupId,
        purpose: group.purpose,
        sourceImageId
      });
    });
  };
}
