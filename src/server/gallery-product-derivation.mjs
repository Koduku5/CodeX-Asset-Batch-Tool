import { getImageDerivationPreset, listImageDerivationPresets, makeImageDerivationPresetSnapshot, publicImageDerivationPreset } from '../../engine/scripts/lib/image-revision/derivation-presets.mjs';
import { makeProductId, normalizeProductParameters, productInstruction } from '../../engine/scripts/lib/image-revision/product-contracts.mjs';

import { normalizeStyleTarget, matchesStyleTarget, resolveStyleDerivation } from './gallery-style-derivation.mjs';
import { validateImageDerivationPresetSnapshot } from '../../engine/scripts/lib/image-revision/derivation-presets.mjs';
import { canonicalSha256 } from '../../engine/scripts/lib/pipeline_runtime.mjs';

export function createGalleryProductDerivation({
  assertProjectId, normalizeImageIds, resolveSelection, resolveDurableQueue,
  enqueueBatch, makeBatchId, fail, galleryService
}) {
  const listDerivationPresets = ({ projectId } = {}) => {
    assertProjectId(projectId);
    return { version: 1, presets: listImageDerivationPresets().map((preset) => ({
      ...publicImageDerivationPreset(preset), instruction: preset.buildPrompt({ basePrompt: '' })
    })) };
  };
  const receipt = (projectId, batchId, preset, items) => ({
    version: 3, projectId, batchId, status: 'queued', imageIds: items.map((item) => item.imageId),
    preset: preset ? publicImageDerivationPreset(preset) : null,
    sourceImageIds: items.map((item) => item.sourceReference.imageId),
    targets: items.map((item) => ({ sourceImageId: item.sourceReference.imageId,
      imageId: item.imageId, groupId: item.imageOwner.productId, purpose: item.outputPurpose }))
  });
  const normalize = ({ projectId, imageIds, presetId = null, presetSnapshot, instruction, parameters, target }) => {
    const id = assertProjectId(projectId);
    const ids = normalizeImageIds(imageIds);
    if (ids.length !== 1) fail('SINGLE_DERIVATION_REQUIRED', '请选择一个具体图片版本发起衍生');
    let preset, text, params, styleTarget;
    try {
      styleTarget = normalizeStyleTarget(target, fail);
      if (styleTarget && presetId) fail('INVALID_DERIVATION_TARGET', '新造型不能同时使用补充图片预设');
      preset = presetSnapshot ? validateImageDerivationPresetSnapshot(presetSnapshot) : presetId ? getImageDerivationPreset(presetId) : null;
      text = productInstruction(instruction ?? preset?.buildPrompt({ basePrompt: '' }));
      params = normalizeProductParameters(parameters);
    } catch (cause) { fail('INVALID_DERIVATION_REQUEST', '请检查衍生预设、制作要求及画幅', { cause }); }
    return { id, ids, preset, text, params, styleTarget };
  };
  const prepareDerivation = async (request, { batchId, identityKey = batchId }) => {
    const { id, ids, preset, text, params, styleTarget } = normalize(request);
    const { project, sources } = await resolveSelection({ projectId: id, imageIds: ids });
    const source = sources[0];
    if (preset && preset.kind !== 'saved-preset' && !(preset.acceptedSourceAssetTypes ?? [preset.assetType]).includes(source.effectiveAssetType ?? source.assetType)) {
      fail('DERIVATION_ASSET_UNSUPPORTED', '预设不支持选中图片的类型', { status: 409 });
    }
    const { styles } = await galleryService.listStyles({ projectId: id });
    const style = styles.find((item) => item.images.some((image) => image.imageId === source.imageId));
    const selected = style?.images.find((image) => image.imageId === source.imageId);
    if (!selected) fail('DERIVATION_SOURCE_STYLE_UNAVAILABLE', '选定图片缺少可确认的造型归属', { status: 409 });
    if (preset?.kind === 'saved-preset' && (source.imageId !== style.currentImageId || selected.outputPurpose !== 'primary'
      || selected.integrityStatus !== 'available')) fail('DERIVATION_CURRENT_MAIN_REQUIRED', '只能对当前有效主图应用预设', { status: 409 });
    const imageOwner = { version: 1, productId: preset?.kind === 'saved-preset'
      ? `grp-${canonicalSha256(['saved-preset-product-v1', style.galleryStyleId, preset.id])}` : makeProductId(identityKey, source.imageId),
      galleryStyleId: style.galleryStyleId, purpose: preset?.kind === 'saved-preset' ? 'supplementary' : preset?.outputPurpose ?? 'supplementary' };
    const targetFields = styleTarget ? await resolveStyleDerivation({ galleryService, projectId: id, batchId: identityKey, source, sourceStyle: style, target: styleTarget, fail }) : {};
    return { skillRoot: project.projectRoot, batchId, requests: [{
      assetKey: source.assetKey, assetId: source.assetId, assetName: source.assetName, assetType: source.assetType,
      parentImageId: null, sourcePath: source.sourcePath, sourceSha256: source.sha256, sourceSize: source.size,
      projectRootIdentity: source.rootIdentity, basePrompt: source.prompt ?? '', revisionInstruction: text,
      operation: 'derivation', presetSnapshot: preset?.kind === 'saved-preset' ? preset : preset ? makeImageDerivationPresetSnapshot(preset) : null,
      ...(request.executionSnapshot ? { executionSnapshot: request.executionSnapshot } : {}),
      imageOwner, ...targetFields, parameters: params, sourceReference: { imageId: source.imageId,
        galleryStyleId: style.galleryStyleId, productId: selected.groupId, sha256: source.sha256, size: source.size }
    }] };
  };
  const createDerivation = async (request = {}) => {
    const { requestId = null } = request;
    if (requestId !== null && (typeof requestId !== 'string' || !/^[a-f0-9]{32}$/u.test(requestId))) fail('INVALID_DERIVATION_REQUEST_ID', '图片衍生请求编号无效');
    const { id, ids, preset, text, params, styleTarget } = normalize(request);
    const batchId = requestId ? `rev-batch-${requestId}` : makeBatchId();
    const matches = (items) => items.length === 1 && items.every((item) => item.taskVersion === 5
      && matchesStyleTarget(item, styleTarget) && item.operation === 'derivation' && item.sourceReference.imageId === ids[0]
      && (item.presetSnapshot?.id ?? null) === (preset?.id ?? null)
      && (item.presetSnapshot?.version ?? null) === (preset?.version ?? null)
      && item.revisionInstruction === text && item.parameters.aspectRatio === params.aspectRatio);
    const existing = async () => {
      const { project, queue } = await resolveDurableQueue(id);
      const items = queue.items.filter((item) => item.batchId === batchId);
      if (!items.length) return null;
      if (!matches(items) || items.some((item) => item.projectRootIdentity !== project.rootIdentity)) fail('DERIVATION_REQUEST_CONFLICT', '同一衍生请求编号已用于不同参数', { status: 409 });
      return receipt(id, batchId, preset, items);
    };
    if (requestId) { const replay = await existing(); if (replay) return replay; }
    const prepared = await prepareDerivation(request, { batchId });
    try {
      const result = await enqueueBatch(prepared);
      return receipt(id, batchId, preset, result.items);
    } catch (cause) {
      if (requestId) { const replay = await existing(); if (replay) return replay; }
      fail(cause?.code ?? 'REVISION_QUEUE_UNAVAILABLE', '衍生任务写入失败', { status: 503, cause });
    }
  };
  return { createDerivation, prepareDerivation, listDerivationPresets };
}

// Existing purpose groups remain one known product; immutable receipts keep their original format.
export async function adaptKnownProductSources(galleryService, projectId, sources, fail) {
  if (!sources.some((source) => source.groupId && source.derivation && !source.imageOwner)) return sources;
  const { styles } = await galleryService.listStyles({ projectId });
  return sources.map((source) => {
    if (source.imageOwner || !source.groupId || !source.derivation) return source;
    const style = styles.find((item) => item.images.some((image) => image.imageId === source.imageId));
    if (!style) fail('DERIVATION_SOURCE_STYLE_UNAVAILABLE', '产物缺少可确认的造型归属', { status: 409 });
    return { ...source, imageOwner: { version: 1, productId: source.groupId,
      galleryStyleId: style.galleryStyleId, purpose: source.outputPurpose } };
  });
}
