import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readSafeJson, readVerifiedPng } from './path-safety.mjs';
import { writeJsonAtomic } from './persistence.mjs';
import { assertStyleId, normalizeStyle } from './style-contracts.mjs';
import { fail } from './errors.mjs';
import { adaptLegacyStyles, styleDto } from './style-read-adapter.mjs';
import { readFormalStyleIdentity } from './formal-style-identity.mjs';

const catalogPath = (root) => join(root, '.ka/state/gallery/styles.json');
const readCatalog = async (root) => {
  const value = await readSafeJson(root, catalogPath(root), { optional: true });
  if (value === null) return [];
  if (value.version !== 1 || !Array.isArray(value.styles)) {
    fail('GALLERY_STYLE_STATE_INVALID', '图库造型目录无效', { status: 409 });
  }
  const styles = value.styles.map(normalizeStyle);
  if (new Set(styles.map((style) => style.galleryStyleId)).size !== styles.length) {
    fail('GALLERY_STYLE_STATE_INVALID', '图库造型身份重复', { status: 409 });
  }
  return styles;
};
export const createGalleryStyleOperations = ({ withReconciledIndex, assertRootIdentityUnchanged, clock }) => {
  const save = (context, styles) => writeJsonAtomic(context.projectRoot, catalogPath(context.projectRoot), {
    version: 1, styles: styles.filter((style) => !context.importedStyleIds?.has(style.galleryStyleId))
  }, { beforeWrite: () => assertRootIdentityUnchanged(context) });
  const read = async (context) => {
    const stored = await readCatalog(context.projectRoot);
    const identity = await readFormalStyleIdentity(context, stored);
    context.importedBindings = identity?.bindings ?? new Map();
    context.entities = identity?.entities ?? new Map();
    context.currentFormalIds = identity?.currentIds ?? null;
    context.importedStyleIds = new Set(identity?.imported ? identity.styles.map((style) => style.galleryStyleId) : []);
    if (stored.some((style) => context.importedStyleIds.has(style.galleryStyleId))) {
      fail('GALLERY_STYLE_CONFLICT', '导入造型身份与已有图库登记冲突', { status: 409 });
    }
    const projected = (identity?.styles ?? []).map((style) => {
      const binding = context.importedBindings.get(style.galleryStyleId);
      return { ...style, ...(binding ? { legacyAssetKey: `${binding.assetType}:${binding.assetId}` } : {}) };
    });
    const projectedIds = new Set(projected.map((style) => style.galleryStyleId));
    const projectedKeys = new Set(projected.map((style) => style.legacyAssetKey));
    const retained = stored.filter((style) => !projectedIds.has(style.galleryStyleId) && !projectedKeys.has(style.legacyAssetKey));
    const adapted = adaptLegacyStyles(context, [...retained, ...projected]);
    if (!isDeepStrictEqual(adapted.styles.filter((style) => !context.importedStyleIds.has(style.galleryStyleId)), stored)) {
      await save(context, adapted.styles);
    }
    return adapted;
  };
  const listStyles = async ({ projectId } = {}) => withReconciledIndex(projectId, async (snapshot) => {
    const context = { ...snapshot };
    const { styles, receiptsByKey } = await read(context);
    const managedKeys = new Set([...context.importedBindings.values()].map((binding) => `${binding.assetType}:${binding.assetId}`));
    return { version: 1, projectId: context.id,
      styles: styles.filter((style) => context.importedBindings.has(style.galleryStyleId)
        || !(receiptsByKey.get(style.legacyAssetKey) ?? []).some((receipt) => managedKeys.has(receipt.assetKey)))
        .filter((style) => !context.currentFormalIds
        || context.importedBindings.has(style.galleryStyleId)
        || !style.firstFormalBinding || style.firstFormalBinding.projectId !== context.id
        || context.currentFormalIds.has(context.lifecycle.assetAliases.assets[style.firstFormalBinding.assetId]
          ?? style.firstFormalBinding.assetId)).map((style) => styleDto(style, context, receiptsByKey)) };
  });
  const getStyle = async ({ projectId, galleryStyleId } = {}) => {
    assertStyleId(galleryStyleId);
    const result = await listStyles({ projectId });
    const style = result.styles.find((item) => item.galleryStyleId === galleryStyleId);
    if (!style) fail('GALLERY_STYLE_NOT_FOUND', '图库造型不存在', { status: 404 });
    return style;
  };
  const registerStyle = async ({ projectId, style } = {}) => withReconciledIndex(projectId, async (snapshot) => {
    const context = { ...snapshot };
    const { styles, receiptsByKey } = await read(context);
    if (style?.legacyAssetKey !== undefined) {
      fail('INVALID_GALLERY_STYLE', '旧图库身份只能通过集中读取适配登记', { status: 422 });
    }
    const galleryStyleId = style?.galleryStyleId ?? `style-${randomUUID().replaceAll('-', '')}`;
    const existing = styles.find((item) => item.galleryStyleId === galleryStyleId);
    const normalized = normalizeStyle({
      ...style, galleryStyleId,
      description: style?.description ?? '',
      creationSource: { projectId: context.id, seasonNumber: null, galleryStyleId, ...style?.creationSource },
      firstFormalBinding: style?.firstFormalBinding ?? null,
      createdAt: existing?.createdAt ?? clock().toISOString()
    });
    if (existing && !isDeepStrictEqual(existing, normalized)) {
      fail('GALLERY_STYLE_CONFLICT', '图库造型身份已登记其他内容', { status: 409 });
    }
    if (!existing && normalized.sourceReference) {
      const reference = normalized.sourceReference;
      const source = styles.find((item) => item.galleryStyleId === reference.galleryStyleId);
      const receipt = [...(receiptsByKey.get(source?.legacyAssetKey) ?? []), ...(receiptsByKey.get(source?.galleryStyleId) ?? [])]
        .find((item) => item.imageId === reference.imageId);
      if (reference.projectId !== context.id || !receipt || receipt.source.sha256 !== reference.sha256
        || !['root', 'ok'].includes(receipt.lineageStatus)) {
        fail('GALLERY_STYLE_REFERENCE_MISMATCH', '造型参考快照与来源图库图片不一致', { status: 409 });
      }
      await readVerifiedPng(context.projectRoot, receipt.blobPath, { expected: receipt.source });
    }
    if (!existing) await save(context, [...styles, normalized]);
    return styleDto(normalized, context, receiptsByKey);
  });
  return { listStyles, getStyle, registerStyle };
};
