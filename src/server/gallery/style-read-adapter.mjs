import { createHash } from 'node:crypto';
import { normalizeStyle } from './style-contracts.mjs';

// Storage identity precedes reversible external binding. Alias maps connect old
// and new formal IDs, while immutable receipts retain the original ID verbatim.
const legacyKey = (receipt, aliases) => {
  const type = receipt.storageAssetType ?? receipt.assetType;
  const id = receipt.storageAssetId ?? receipt.assetId;
  const original = Object.entries(aliases.assets).find(([, target]) => target === id)?.[0] ?? id;
  return `${type}:${original}`;
};

export const adaptLegacyStyles = (context, stored) => {
  const styles = [...stored];
  const receiptsByKey = new Map();
  for (const receipt of context.index.receipts) {
    const key = receipt.imageOwner ? receipt.imageOwner.galleryStyleId : legacyKey(receipt, context.lifecycle.assetAliases);
    const versions = receiptsByKey.get(key) ?? [];
    versions.push(receipt);
    receiptsByKey.set(key, versions);
  }
  for (const [key, versions] of receiptsByKey) {
    if (styles.some((style) => style.legacyAssetKey === key || style.galleryStyleId === key)) continue;
    const first = [...versions].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)
      || a.imageId.localeCompare(b.imageId))[0];
    const galleryStyleId = `style-${createHash('sha256').update(JSON.stringify([context.id, key])).digest('hex').slice(0, 32)}`;
    const assetType = first.storageAssetType ?? first.assetType;
    styles.push(normalizeStyle({
      galleryStyleId,
      // An unresolved legacy family is not evidence that two named people are
      // one entity. Later identity review can supply the confirmed entity ID.
      entityId: `legacy-${galleryStyleId}`,
      name: first.storageAssetName ?? first.assetName,
      description: '', assetType,
      creationSource: { projectId: context.id, seasonNumber: null, galleryStyleId },
      // Reversible external bindings do not prove a first formal publication.
      firstFormalBinding: assetType === 'external' ? null : {
        projectId: context.id, seasonNumber: null, assetType,
        assetId: key.slice(key.indexOf(':') + 1)
      },
      createdAt: first.createdAt, legacyAssetKey: key
    }));
  }
  return { styles, receiptsByKey };
};

export const indexStyleReceipts = (receipts) => {
  const ownedByStyleId = new Map();
  const unownedByAssetKey = new Map();
  const order = new Map();
  for (const [position, receipt] of receipts.entries()) {
    order.set(receipt, position);
    const index = receipt.imageOwner ? ownedByStyleId : unownedByAssetKey;
    const key = receipt.imageOwner?.galleryStyleId ?? receipt.assetKey;
    const bucket = index.get(key);
    if (bucket) bucket.push(receipt);
    else index.set(key, [receipt]);
  }
  return { order, ownedByStyleId, unownedByAssetKey };
};

export const styleDto = (style, context, receiptsByKey, receiptIndex = null) => {
  const { legacyAssetKey: key, ...publicStyle } = style;
  const binding = context.importedBindings?.get(style.galleryStyleId);
  const indexed = receiptIndex ?? indexStyleReceipts(context.index.receipts);
  const owned = indexed.ownedByStyleId.get(style.galleryStyleId) ?? [];
  const unowned = binding
    ? indexed.unownedByAssetKey.get(`${binding.assetType}:${binding.assetId}`) ?? []
    : (receiptsByKey.get(key) ?? []).filter((receipt) => !receipt.imageOwner);
  const receipts = owned.length && unowned.length
    ? [...owned, ...unowned].sort((left, right) => indexed.order.get(left) - indexed.order.get(right))
    : owned.length ? owned : unowned;
  const first = receipts[0];
  const currentFormalBinding = binding ? { assetId: binding.assetId, assetType: binding.assetType }
    : first && (key || style.firstFormalBinding?.projectId === context.id) && first.assetType !== 'external' ? {
    assetId: first.assetId, assetType: first.assetType
  } : null;
  return {
    ...publicStyle,
    assetType: currentFormalBinding?.assetType ?? publicStyle.assetType,
    assetId: currentFormalBinding?.assetId ?? null,
    // Version/group reads use the effective receipt identity, including unbound imports.
    imageAssetId: currentFormalBinding?.assetId ?? first?.assetId ?? style.galleryStyleId,
    entity: context.entities?.get(style.entityId) ?? {
      entityId: style.entityId, name: style.entityName ?? style.name, defaultStyleId: null, defaultReason: '来源尚未确认基础形态'
    },
    currentFormalBinding,
    currentImageId: receipts.find((receipt) => receipt.outputPurpose === 'primary'
      && context.index.currentByAsset[receipt.assetKey] === receipt.imageId)?.imageId ?? null,
    ...(currentFormalBinding || receipts.some((receipt) => receipt.imageOwner) ? { coverImageId:
      receipts.find((receipt) => receipt.outputPurpose === 'primary'
        && context.index.currentByAsset[receipt.assetKey] === receipt.imageId)?.imageId
      ?? receipts.find((receipt) => context.index.currentByGroup[receipt.groupId] === receipt.imageId)?.imageId
      ?? (currentFormalBinding && key ? [...receipts]
        .filter((receipt) => receipt.integrityStatus === 'available' && ['root', 'ok'].includes(receipt.lineageStatus))
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.imageId.localeCompare(a.imageId))[0]?.imageId : null)
      ?? null } : {}),
    images: receipts.map((receipt) => ({
      imageId: receipt.imageId,
      galleryStyleId: style.galleryStyleId,
      groupId: receipt.groupId,
      outputPurpose: receipt.outputPurpose,
      // Legacy turnaround roots retain their primary-image parent; turnaround
      // repairs retain their turnaround parent. This is not a cross-style link.
      relationshipVersion: receipt.imageOwner ? 2 : 1,
      parentImageId: receipt.parentImageId,
      sourceReference: receipt.sourceReference ?? null,
      crossSeasonSource: receipt.crossSeasonSource ?? null,
      derivation: receipt.derivation,
      lineageStatus: receipt.lineageStatus,
      integrityStatus: receipt.integrityStatus,
      isCurrent: context.index.currentByGroup[receipt.groupId] === receipt.imageId
    }))
  };
};
