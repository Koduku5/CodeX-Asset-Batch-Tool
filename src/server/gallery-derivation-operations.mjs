import {
  describeImageDerivationPreset,
  getImageDerivationPreset,
  listImageDerivationPresets,
  makeImageDerivationPresetSnapshot,
  publicImageDerivationPreset
} from '../../engine/scripts/lib/image-revision/derivation-presets.mjs';

export function createGalleryDerivationOperations({
  assertProjectId,
  resolveSelection,
  enqueueBatch,
  makeBatchId,
  fail
}) {
  const listDerivationPresets = ({ projectId } = {}) => {
    assertProjectId(projectId);
    return Object.freeze({
      version: 1,
      presets: Object.freeze(
        listImageDerivationPresets().map(publicImageDerivationPreset)
      )
    });
  };

  const createDerivation = async ({ projectId, imageIds, presetId } = {}) => {
    let preset;
    try {
      preset = getImageDerivationPreset(presetId);
    } catch (error) {
      fail('INVALID_DERIVATION_PRESET', '图片衍生预设无效', { cause: error });
    }
    const selection = await resolveSelection({ projectId, imageIds });
    const { id, project, selectedImageIds, sources } = selection;
    if (sources.some((source) => source.assetType !== preset.assetType)) {
      fail('DERIVATION_ASSET_UNSUPPORTED', `${preset.title}不支持所选资产类型`, { status: 409 });
    }
    if (sources.some((source) => (source.outputPurpose ?? 'primary') !== preset.sourcePurpose)) {
      fail('DERIVATION_SOURCE_UNSUPPORTED', `${preset.title}不支持所选图片用途`, { status: 409 });
    }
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
          revisionInstruction: describeImageDerivationPreset(preset),
          presetSnapshot: makeImageDerivationPresetSnapshot(preset)
        }))
      });
    } catch (error) {
      if (error?.code === 'REVISION_SOURCE_CHANGED') {
        fail('REVISION_SOURCE_CHANGED', '衍生源图在选择与入队之间发生变化', {
          status: 409,
          cause: error
        });
      }
      fail('REVISION_QUEUE_UNAVAILABLE', '图片衍生任务写入失败', { status: 503, cause: error });
    }
    const childImageIds = enqueued?.items?.map((item) => item.imageId);
    if (enqueued?.batchId !== batchId
      || !Array.isArray(childImageIds)
      || childImageIds.length !== selectedImageIds.length) {
      fail('REVISION_QUEUE_INVALID', '图片衍生任务回执无效', { status: 500 });
    }
    return Object.freeze({
      version: 1,
      projectId: id,
      batchId,
      status: 'queued',
      imageIds: Object.freeze(childImageIds),
      preset: publicImageDerivationPreset(preset),
      sourceImageIds: Object.freeze(selectedImageIds)
    });
  };

  return Object.freeze({ createDerivation, listDerivationPresets });
}
