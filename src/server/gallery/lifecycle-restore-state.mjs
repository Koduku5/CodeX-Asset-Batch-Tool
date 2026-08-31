import { fail } from './errors.mjs';
import { galleryNamespaceKey } from './stable-output-paths.mjs';

export const mergeRestoreDeliveryState = ({
  currentState,
  outputIdentityByGroup = {},
  unownedOutputByGroup = {},
  missingOutputByGroup = {}
}) => {
  const mergedOutputIdentityByGroup = { ...(currentState?.outputIdentityByGroup ?? {}) };
  const mergedUnownedOutputByGroup = { ...(currentState?.unownedOutputByGroup ?? {}) };
  const mergedMissingOutputByGroup = { ...(currentState?.missingOutputByGroup ?? {}) };
  const legacyUnsyncedOutputByGroup = {
    ...(currentState?.legacyUnsyncedOutputByGroup ?? {})
  };
  for (const [groupId, identity] of Object.entries(
    outputIdentityByGroup
  )) {
    mergedOutputIdentityByGroup[groupId] = identity;
    delete mergedUnownedOutputByGroup[groupId];
    delete mergedMissingOutputByGroup[groupId];
    delete legacyUnsyncedOutputByGroup[groupId];
  }
  for (const [groupId, imageId] of Object.entries(
    unownedOutputByGroup
  )) {
    mergedUnownedOutputByGroup[groupId] = imageId;
    delete mergedOutputIdentityByGroup[groupId];
    delete mergedMissingOutputByGroup[groupId];
    legacyUnsyncedOutputByGroup[groupId] = imageId;
  }
  for (const [groupId, imageId] of Object.entries(missingOutputByGroup)) {
    mergedMissingOutputByGroup[groupId] = imageId;
    delete mergedOutputIdentityByGroup[groupId];
    delete mergedUnownedOutputByGroup[groupId];
    delete legacyUnsyncedOutputByGroup[groupId];
  }
  return {
    outputIdentityByGroup: mergedOutputIdentityByGroup,
    unownedOutputByGroup: mergedUnownedOutputByGroup,
    missingOutputByGroup: mergedMissingOutputByGroup,
    legacyUnsyncedOutputByGroup
  };
};

export const planTrashRestoreState = async ({
  entry,
  receipts,
  currentIndex,
  classifyDelivery,
  context
}) => {
  const plannedPrior = entry.previousCurrentImageId
    ? receipts.get(entry.previousCurrentImageId)
    : null;
  const previousCurrentImageId = plannedPrior
    && !currentIndex.currentByAsset[plannedPrior.assetKey]
    ? plannedPrior.imageId
    : null;
  const previousCurrentByGroup = Object.fromEntries(Object.entries(
    entry.previousCurrentByGroup
  ).map(([groupId, imageId]) => [
    groupId,
    currentIndex.currentByGroup[groupId] ? null : imageId
  ]));
  const outputByGroup = Object.fromEntries(Object.entries(previousCurrentByGroup)
    .filter(([groupId, imageId]) => imageId && entry.outputByGroup[groupId])
    .map(([groupId]) => [groupId, entry.outputByGroup[groupId]]));
  for (const [groupId, outputPath] of Object.entries(outputByGroup)) {
    const outputNamespace = galleryNamespaceKey(outputPath);
    const conflictingGroupId = Object.entries(currentIndex.outputByGroup ?? {})
      .find(([existingGroupId, existingPath]) => (
        existingGroupId !== groupId
        && galleryNamespaceKey(existingPath) === outputNamespace
      ))?.[0];
    if (conflictingGroupId) {
      fail('GALLERY_OUTPUT_PATH_CONFLICT', '恢复的主图稳定输出已由其他图片组占用', {
        status: 409
      });
    }
  }
  const restoredHistoryImageIds = entry.versions
    .filter((version) => previousCurrentByGroup[version.groupId] !== version.imageId)
    .map((version) => version.imageId);
  const outputIdentityByGroup = {};
  const unownedOutputByGroup = {};
  const missingOutputByGroup = {};
  for (const [groupId, imageId] of Object.entries(previousCurrentByGroup)) {
    const receipt = imageId ? receipts.get(imageId) : null;
    const outputPath = entry.outputByGroup[groupId];
    if (!receipt || receipt.outputPurpose !== 'primary' || !outputPath) continue;
    const delivery = await classifyDelivery(
      context,
      outputPath,
      receipt.source,
      entry.outputOwnershipByGroup[groupId]?.identity ?? null
    );
    if (delivery.disposition === 'owned') outputIdentityByGroup[groupId] = delivery.identity;
    else if (delivery.disposition === 'unowned') unownedOutputByGroup[groupId] = imageId;
    else if (delivery.disposition === 'missing') missingOutputByGroup[groupId] = imageId;
  }
  return Object.freeze({
    previousCurrentImageId,
    previousCurrentByGroup,
    outputByGroup,
    restoredHistoryImageIds,
    outputIdentityByGroup,
    unownedOutputByGroup,
    missingOutputByGroup,
    unownedSourceImageIds: [...new Set([
      ...(currentIndex.unownedSourceImageIds ?? []),
      ...entry.imageIds
    ])].sort(),
    approvedImageIds: entry.versions
      .filter((version) => version.wasApproved)
      .map((version) => version.imageId)
      .sort()
  });
};

export const applyRestorePublicationState = ({
  currentState,
  publication,
  receipts,
  groupIdForReceipt
}) => {
  if (!publication?.restore) return currentState;
  const currentByGroup = { ...(currentState?.currentByGroup ?? {}) };
  for (const [groupId, imageId] of Object.entries(publication.restore.previousCurrentByGroup)) {
    const receipt = imageId ? receipts.get(imageId) : null;
    if (receipt && groupIdForReceipt(receipt) === groupId) currentByGroup[groupId] = imageId;
  }
  const currentByAsset = { ...(currentState?.currentByAsset ?? {}) };
  const outputByGroup = {
    ...(currentState?.outputByGroup ?? {}),
    ...(publication.restore.outputByGroup ?? {})
  };
  const priorId = publication.restore.previousCurrentImageId;
  const prior = priorId ? receipts.get(priorId) : null;
  if (prior) currentByAsset[prior.assetKey] = prior.imageId;
  const restoredHistoryImageIds = new Set(currentState?.restoredHistoryImageIds ?? []);
  for (const imageId of publication.restore.restoredHistoryImageIds) {
    restoredHistoryImageIds.add(imageId);
  }
  const deliveryState = mergeRestoreDeliveryState({
    currentState,
    outputIdentityByGroup: publication.restore.outputIdentityByGroup,
    unownedOutputByGroup: publication.restore.unownedOutputByGroup,
    missingOutputByGroup: publication.restore.missingOutputByGroup
  });
  const sourceIdentityByImageId = { ...(currentState?.sourceIdentityByImageId ?? {}) };
  const unownedSourceImageIds = new Set(currentState?.unownedSourceImageIds ?? []);
  const approvedImageIds = new Set(currentState?.approvedImageIds ?? []);
  for (const imageId of publication.restore.approvedImageIds ?? []) {
    approvedImageIds.add(imageId);
  }
  for (const imageId of publication.restore.unownedSourceImageIds ?? []) {
    delete sourceIdentityByImageId[imageId];
    unownedSourceImageIds.add(imageId);
  }
  return {
    ...(currentState ?? {}),
    currentByGroup,
    currentByAsset,
    outputByGroup,
    ...deliveryState,
    sourceIdentityByImageId,
    unownedSourceImageIds: [...unownedSourceImageIds],
    approvedImageIds: [...approvedImageIds],
    restoredHistoryImageIds: [...restoredHistoryImageIds]
  };
};
