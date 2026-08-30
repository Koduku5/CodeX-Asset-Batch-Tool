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
  const priorId = publication.restore.previousCurrentImageId;
  const prior = priorId ? receipts.get(priorId) : null;
  if (prior) currentByAsset[prior.assetKey] = prior.imageId;
  const restoredHistoryImageIds = new Set(currentState?.restoredHistoryImageIds ?? []);
  for (const imageId of publication.restore.restoredHistoryImageIds) {
    restoredHistoryImageIds.add(imageId);
  }
  return {
    ...(currentState ?? {}),
    currentByGroup,
    currentByAsset,
    restoredHistoryImageIds: [...restoredHistoryImageIds]
  };
};
