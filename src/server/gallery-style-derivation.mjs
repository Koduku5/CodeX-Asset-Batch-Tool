import { canonicalSha256, hasExactKeys } from '../../engine/scripts/lib/pipeline_runtime.mjs';
import { STYLE_SPECIFICATIONS } from '../../engine/scripts/lib/image-revision/style-target-contracts.mjs';
import { productInstruction } from '../../engine/scripts/lib/image-revision/product-contracts.mjs';
import { makePrimaryImageGroupId } from './gallery/service-contracts.mjs';

export function normalizeStyleTarget(target, fail) {
  if (target === undefined || target === null) return null;
  if (hasExactKeys(target, ['kind', 'galleryStyleId', 'identityInstruction']) && target.kind === 'existing'
    && /^style-[a-f0-9]{32}$/u.test(target.galleryStyleId)) {
    return { ...target, identityInstruction: productInstruction(target.identityInstruction) };
  }
  if (hasExactKeys(target, ['kind', 'name', 'description', 'identityInstruction']) && target.kind === 'free'
    && typeof target.name === 'string' && target.name.trim() && target.name.trim().length <= 500
    && !target.name.includes('\0') && typeof target.description === 'string'
    && target.description.trim() && target.description.length <= 65536 && !target.description.includes('\0')) {
    return { ...target, name: target.name.trim(), description: target.description.trim(),
      identityInstruction: productInstruction(target.identityInstruction) };
  }
  fail('INVALID_DERIVATION_TARGET', '请检查目标造型、外观说明和身份延续要求');
}

export function matchesStyleTarget(item, target) {
  const frozen = item.targetSnapshot;
  if (!target) return !frozen;
  return Boolean(frozen && frozen.identityInstruction === target.identityInstruction
    && (target.kind === 'existing' ? frozen.galleryStyleId === target.galleryStyleId
      : frozen.formalAssetId === null && frozen.name === target.name && frozen.description === target.description));
}

export async function resolveStyleDerivation({ galleryService, projectId, batchId, source, sourceStyle, target, fail }) {
  if (!STYLE_SPECIFICATIONS[sourceStyle.assetType]) fail('DERIVATION_ASSET_UNSUPPORTED', '该来源类型不支持新造型');
  let style;
  if (target.kind === 'existing') {
    style = await galleryService.getStyle({ projectId, galleryStyleId: target.galleryStyleId });
    if (style.entityId !== sourceStyle.entityId || style.assetType !== sourceStyle.assetType
      || style.galleryStyleId === sourceStyle.galleryStyleId) {
      fail('DERIVATION_TARGET_MISMATCH', '目标须为同一主体的另一造型', { status: 409 });
    }
  } else {
    style = await galleryService.registerStyle({ projectId, style: {
      galleryStyleId: `style-${canonicalSha256(['style-derivation', projectId, batchId]).slice(0, 32)}`,
      entityId: sourceStyle.entityId, assetType: sourceStyle.assetType,
      entityName: sourceStyle.entity.name,
      name: target.name, description: target.description,
      creationSource: { seasonNumber: sourceStyle.creationSource.projectId === projectId ? sourceStyle.creationSource.seasonNumber : null },
      sourceReference: { projectId, galleryStyleId: sourceStyle.galleryStyleId,
        imageId: source.imageId, sha256: source.sha256 }
    } });
  }
  const assetId = style.currentFormalBinding?.assetId ?? style.galleryStyleId;
  const assetKey = `${style.assetType}:${assetId}`;
  return {
    assetId, assetKey, assetType: style.assetType, assetName: `${sourceStyle.entity.name}·${style.name}`,
    imageOwner: { version: 1, productId: makePrimaryImageGroupId(assetKey), galleryStyleId: style.galleryStyleId, purpose: 'primary' },
    targetSnapshot: { galleryStyleId: style.galleryStyleId, entityId: style.entityId,
      name: style.name, description: style.description, assetType: style.assetType,
      formalAssetId: style.currentFormalBinding?.assetId ?? null,
      identityInstruction: target.identityInstruction, categorySpecification: STYLE_SPECIFICATIONS[style.assetType] }
  };
}
