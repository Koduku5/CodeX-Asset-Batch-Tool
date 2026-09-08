import { canonicalSha256, hasExactKeys } from '../../engine/scripts/lib/pipeline_runtime.mjs';
import { normalizeProductParameters, productInstruction } from '../../engine/scripts/lib/image-revision/product-contracts.mjs';
import { getImageDerivationPreset } from '../../engine/scripts/lib/image-revision/derivation-presets.mjs';
import { normalizeStyleTarget } from './gallery-style-derivation.mjs';
import { validateImageDerivationPresetSnapshot } from '../../engine/scripts/lib/image-revision/derivation-presets.mjs';
import { validateGalleryExecutionSnapshot } from '../shared/gallery-execution-contract.mjs';

export function normalizeDerivationDemand(input, fail) {
  if (!Array.isArray(input.items) || !input.items.length || input.items.length > 10000) fail('INVALID_DERIVATION_ITEMS', '请选择 1 至 10000 项衍生需求');
  if (!/^[a-f0-9]{32}$/u.test(input.requestId)) fail('INVALID_DERIVATION_REQUEST_ID', '衍生请求编号无效');
  const saved = input.presetSnapshot ? validateImageDerivationPresetSnapshot(input.presetSnapshot) : null;
  const preset = saved ?? (input.presetId ? getImageDerivationPreset(input.presetId) : null);
  const instruction = productInstruction(input.instruction ?? preset?.buildPrompt({ basePrompt: '' }));
  const parameters = normalizeProductParameters(input.parameters);
  const keys = new Set();
  const items = input.items.map((item) => {
    if (!hasExactKeys(item, item?.target === undefined ? ['source'] : ['source', 'target'])) fail('INVALID_DERIVATION_ITEM', '衍生需求格式无效');
    const source = item.source;
    const exact = hasExactKeys(source, ['imageId']) && /^img-[a-f0-9]{64}$/u.test(source.imageId);
    const waiting = hasExactKeys(source, source?.productId === undefined ? ['galleryStyleId'] : ['galleryStyleId', 'productId']) && /^style-[a-f0-9]{32}$/u.test(source.galleryStyleId)
      && (source.productId === undefined || typeof source.productId === 'string' && /^grp-[a-f0-9]{64}$/u.test(source.productId));
    if (!exact && !waiting) fail('INVALID_DERIVATION_SOURCE', '请指定图片版本或等待参考造型');
    const target = normalizeStyleTarget(item.target, fail);
    if (target && preset) fail('INVALID_DERIVATION_TARGET', '新造型不能同时使用补充图片预设');
    const key = canonicalSha256({ source, target });
    if (keys.has(key)) fail('DUPLICATE_DERIVATION_ITEM', '批次中存在重复的来源与目标');
    keys.add(key);
    return { source: { ...source }, target };
  });
  return { items, instruction, parameters, presetId: preset?.id ?? null, ...(saved ? { presetSnapshot: saved } : {}),
    ...(input.executionSnapshot ? { executionSnapshot: validateGalleryExecutionSnapshot(input.executionSnapshot) } : {}) };
}

export const findDemandSourceStyle = (styles, source) => source.imageId
  ? styles.find((style) => style.images.some((image) => image.imageId === source.imageId))
  : styles.find((style) => style.galleryStyleId === source.galleryStyleId);

export function validateDemandCatalog(request, styles, fail) {
  return request.items.map(({ source, target }) => {
    const style = findDemandSourceStyle(styles, source);
    if (!style) fail('DERIVATION_SOURCE_STYLE_UNAVAILABLE', '参考造型或选定版本已不存在', { status: 409 });
    if (source.productId && !style.images.some((image) => image.groupId === source.productId)) fail('DERIVATION_SOURCE_STYLE_UNAVAILABLE', '参考产物不属于选定造型', { status: 409 });
    if (request.presetSnapshot && (target || source.imageId !== style.currentImageId
      || !style.images.some((image) => image.imageId === source.imageId && image.integrityStatus === 'available' && image.outputPurpose === 'primary'))) {
      fail('DERIVATION_CURRENT_MAIN_REQUIRED', '只能使用当前有效主图；图片已切换时请重新选择', { status: 409 });
    }
    const preset = request.presetSnapshot ? null : request.presetId ? getImageDerivationPreset(request.presetId) : null;
    if (preset && !(preset.acceptedSourceAssetTypes ?? [preset.assetType]).includes(style.assetType)) fail('DERIVATION_ASSET_UNSUPPORTED', '预设不支持选定来源的类别');
    const destination = target?.kind === 'existing' ? styles.find((candidate) => candidate.galleryStyleId === target.galleryStyleId) : null;
    if (target?.kind === 'existing' && (!destination || destination.entityId !== style.entityId
      || destination.assetType !== style.assetType || destination.galleryStyleId === style.galleryStyleId)) fail('DERIVATION_TARGET_MISMATCH', '目标须为同一主体的另一造型');
    const season = style.creationSource.seasonNumber;
    return { sourceLabel: `${season ? `第 ${season} 季 · ` : ''}${style.entity.name} · ${style.name}${source.productId ? ' · 补充图片' : ''}`,
      targetLabel: destination ? `${destination.entity.name} · ${destination.name}` : target ? `${style.entity.name} · ${target.name}` : `${style.entity.name} · ${style.name}的补充图片` };
  });
}
