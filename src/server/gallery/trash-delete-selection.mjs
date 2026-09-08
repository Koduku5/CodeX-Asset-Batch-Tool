import {
  findReceipt,
  imageGroupIdForReceipt
} from './service-contracts.mjs';
import {
  galleryNamespaceKey,
  historicalAliasCoveredByReceipt
} from './stable-output-paths.mjs';

export const deletionClosure = (index, rootImageId, scope) => {
  const root = findReceipt(index, rootImageId);
  if (scope === 'single') return Object.freeze([root.imageId]);
  if (scope === 'asset') {
    return Object.freeze(index.receipts
      .filter((receipt) => receipt.assetKey === root.assetKey)
      .map((receipt) => receipt.imageId));
  }
  const selected = new Set([root.imageId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const receipt of index.receipts) {
      if (receipt.parentImageId && selected.has(receipt.parentImageId)
        && !selected.has(receipt.imageId)) {
        selected.add(receipt.imageId);
        changed = true;
      }
    }
  }
  return Object.freeze([...selected]);
};

export const deletedVersionIdentities = async ({
  removedReceipts,
  index,
  durableSourceIdentities,
  captureSourceOwnership
}) => {
  const versions = [];
  for (const rawReceipt of removedReceipts) {
    const receipt = findReceipt(index, rawReceipt.imageId);
    const groupId = receipt.groupId ?? imageGroupIdForReceipt(receipt);
    const stableOutputPath = index.outputByGroup[groupId];
    const isStableOutput = typeof stableOutputPath === 'string'
      && galleryNamespaceKey(stableOutputPath) === galleryNamespaceKey(rawReceipt.source.path);
    const sourceOwnership = isStableOutput ? null : await captureSourceOwnership(
      rawReceipt,
      durableSourceIdentities[rawReceipt.imageId]
    );
    versions.push({
      imageId: receipt.imageId,
      versionId: receipt.imageId,
      assetKey: receipt.assetKey,
      groupId,
      purpose: receipt.outputPurpose ?? 'primary',
      parentImageId: receipt.parentImageId,
      sourceImageId: receipt.parentImageId,
      wasCurrent: index.currentByGroup[groupId] === receipt.imageId,
      wasApproved: index.approvedImageIds.includes(receipt.imageId),
      sourceIdentity: sourceOwnership?.identity ?? null
    });
  }
  return versions;
};

export const coveredHistoricalAliasImageIds = (receipts, imageIds) => {
  const selected = new Set(imageIds);
  const deletedFormalReceipts = imageIds
    .map((imageId) => receipts.get(imageId))
    .filter(Boolean);
  const retainedFormalReceipts = [...receipts.values()].filter((receipt) => (
    !selected.has(receipt.imageId) && receipt.originKind !== 'historical_import'
  ));
  for (const receipt of receipts.values()) {
    if (selected.has(receipt.imageId) || receipt.originKind !== 'historical_import') continue;
    const coveredByDeleted = deletedFormalReceipts.some((formal) => (
      historicalAliasCoveredByReceipt(receipt, formal)
    ));
    const coveredByRetained = retainedFormalReceipts.some((formal) => (
      historicalAliasCoveredByReceipt(receipt, formal)
    ));
    if (coveredByDeleted && !coveredByRetained) selected.add(receipt.imageId);
  }
  return Object.freeze([...selected].filter((imageId) => !imageIds.includes(imageId)));
};

export const permanentDeletionClosure = (receipts, imageIds) => Object.freeze([
  ...imageIds,
  ...coveredHistoricalAliasImageIds(receipts, imageIds)
]);
