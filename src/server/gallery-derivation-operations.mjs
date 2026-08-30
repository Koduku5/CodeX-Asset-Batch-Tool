import {
  describeImageDerivationPreset,
  getImageDerivationPreset,
  listImageDerivationPresets,
  makeImageDerivationPresetSnapshot,
  publicImageDerivationPreset
} from '../../engine/scripts/lib/image-revision/derivation-presets.mjs';
import { getImageRevisionPaths } from '../../engine/scripts/lib/image-revision/paths.mjs';
import {
  IMAGE_GROUP_ID_PATTERN,
  makeDerivedImageGroupId
} from './gallery/service-contracts.mjs';

export function createGalleryDerivationOperations({
  assertProjectId,
  normalizeImageIds,
  resolveSelection,
  resolveDurableQueue,
  enqueueBatch,
  readQueue,
  makeBatchId,
  fail
}) {
  const publicReceipt = ({ id, batchId, preset, sourceImageIds, items }) => {
    const childImageIds = items?.map((item) => item.imageId);
    if (!Array.isArray(childImageIds) || childImageIds.length !== sourceImageIds.length) {
      fail('REVISION_QUEUE_INVALID', '图片衍生任务回执无效', { status: 500 });
    }
    const targets = items.map((item, index) => Object.freeze({
      sourceImageId: sourceImageIds[index],
      imageId: item.imageId,
      groupId: makeDerivedImageGroupId(item.assetKey, preset.outputPurpose),
      purpose: preset.outputPurpose
    }));
    return Object.freeze({
      version: 2,
      projectId: id,
      batchId,
      status: 'queued',
      imageIds: Object.freeze(childImageIds),
      preset: publicImageDerivationPreset(preset),
      sourceImageIds: Object.freeze(sourceImageIds),
      targets: Object.freeze(targets)
    });
  };

  const listDerivationPresets = ({ projectId } = {}) => {
    assertProjectId(projectId);
    return Object.freeze({
      version: 1,
      presets: Object.freeze(
        listImageDerivationPresets().map(publicImageDerivationPreset)
      )
    });
  };

  const createDerivation = async ({ projectId, imageIds, presetId, requestId = null } = {}) => {
    if (requestId !== null
      && (typeof requestId !== 'string' || !/^[a-f0-9]{32}$/u.test(requestId))) {
      fail('INVALID_DERIVATION_REQUEST_ID', '图片衍生请求编号无效', { status: 400 });
    }
    let preset;
    try {
      preset = getImageDerivationPreset(presetId);
    } catch (error) {
      fail('INVALID_DERIVATION_PRESET', '图片衍生预设无效', { cause: error });
    }
    const id = assertProjectId(projectId);
    const requestedImageIds = normalizeImageIds(imageIds);
    const batchId = requestId ? `rev-batch-${requestId}` : makeBatchId();
    if (requestId) {
      let durable;
      try {
        durable = await resolveDurableQueue(id);
      } catch (error) {
        fail('REVISION_QUEUE_UNAVAILABLE', '图片衍生任务状态暂时不可用', {
          status: 503,
          cause: error
        });
      }
      const existing = durable.queue.items.filter((item) => item.batchId === batchId);
      if (existing.length) {
        const matches = existing.length === requestedImageIds.length
          && existing.every((item, index) => (
            item.operation === 'derivation'
            && item.parentImageId === requestedImageIds[index]
            && item.presetSnapshot?.id === preset.id
            && item.presetSnapshot?.version === preset.version
          ));
        if (!matches) {
          fail('DERIVATION_REQUEST_CONFLICT', '同一衍生请求编号已用于不同参数', {
            status: 409
          });
        }
        return publicReceipt({
          id, batchId, preset, sourceImageIds: requestedImageIds, items: existing
        });
      }
    }
    const selection = await resolveSelection({ projectId, imageIds });
    const { project, selectedImageIds, sources } = selection;
    const acceptedSourceAssetTypes = preset.acceptedSourceAssetTypes ?? [preset.assetType];
    if (sources.some((source) => !acceptedSourceAssetTypes.includes(
      source.effectiveAssetType ?? source.assetType
    ))) {
      fail('DERIVATION_ASSET_UNSUPPORTED', `${preset.title}不支持所选资产类型`, { status: 409 });
    }
    const findExisting = async () => {
      if (!requestId) return null;
      const queue = await readQueue(project.projectRoot);
      const existing = queue.items.filter((item) => item.batchId === batchId);
      if (!existing.length) return null;
      const matches = existing.length === sources.length && existing.every((item, index) => (
        item.operation === 'derivation'
        && item.parentImageId === sources[index].imageId
        && item.sourceSha256 === sources[index].sha256
        && item.assetKey === (sources[index].effectiveAssetKey ?? sources[index].assetKey)
        && item.presetSnapshot?.id === preset.id
        && item.presetSnapshot?.version === preset.version
      ));
      if (!matches) {
        fail('DERIVATION_REQUEST_CONFLICT', '同一衍生请求编号已用于不同参数', { status: 409 });
      }
      return existing;
    };
    let enqueued;
    const existing = await findExisting();
    if (existing) enqueued = { batchId, items: existing, reused: true };
    try {
      if (!enqueued) {
        enqueued = await enqueueBatch({
          skillRoot: project.projectRoot,
          batchId,
          requests: sources.map((source) => ({
            assetKey: source.effectiveAssetKey ?? source.assetKey,
            assetId: source.effectiveAssetId ?? source.assetId,
            assetName: source.effectiveAssetName ?? source.assetName,
            assetType: source.effectiveAssetType ?? source.assetType,
            parentImageId: source.imageId,
            sourcePath: source.sourcePath,
            sourceSha256: source.sha256,
            sourceSize: source.size,
            projectRootIdentity: source.rootIdentity,
            basePrompt: source.prompt ?? '',
            revisionInstruction: describeImageDerivationPreset(preset),
            presetSnapshot: makeImageDerivationPresetSnapshot(preset)
          }))
        });
      }
    } catch (error) {
      const raced = await findExisting().catch((recoveryError) => {
        if (recoveryError?.code === 'DERIVATION_REQUEST_CONFLICT') throw recoveryError;
        return null;
      });
      if (raced) {
        enqueued = { batchId, items: raced, reused: true };
      } else {
        if (error?.code === 'REVISION_SOURCE_CHANGED') {
          fail('REVISION_SOURCE_CHANGED', '衍生源图在选择与入队之间发生变化', {
            status: 409,
            cause: error
          });
        }
        fail('REVISION_QUEUE_UNAVAILABLE', '图片衍生任务写入失败', { status: 503, cause: error });
      }
    }
    if (enqueued?.batchId !== batchId) {
      fail('REVISION_QUEUE_INVALID', '图片衍生任务回执无效', { status: 500 });
    }
    return publicReceipt({
      id,
      batchId,
      preset,
      sourceImageIds: selectedImageIds,
      items: enqueued.items
    });
  };

  return Object.freeze({ createDerivation, listDerivationPresets });
}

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
          item.outputPurpose && item.outputPurpose !== 'primary'
            ? makeDerivedImageGroupId(item.assetKey, item.outputPurpose)
            : null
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
