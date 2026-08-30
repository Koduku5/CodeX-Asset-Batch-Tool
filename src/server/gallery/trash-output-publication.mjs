export const publishDeletedAssetOutputs = async ({
  context,
  selected,
  rawReceipts,
  outputByGroup,
  outputOwnershipByGroup,
  deletionId,
  replaceOutputMirrorFromBlob,
  removeOutputMirrorIfOwned
}) => {
  const nextCurrentId = context.index.currentByAsset[selected.assetKey] ?? null;
  const nextCurrent = nextCurrentId
    ? context.index.receipts.find((receipt) => receipt.imageId === nextCurrentId)
    : null;
  const nextOutputOwnership = nextCurrent
    ? outputOwnershipByGroup[nextCurrent.groupId]
    : null;
  if (nextCurrent && (nextCurrent.outputPurpose ?? 'primary') === 'primary'
    && nextOutputOwnership
    && context.index.legacyUnsyncedOutputByGroup?.[nextCurrent.groupId]
      !== nextCurrent.imageId) {
    await replaceOutputMirrorFromBlob(
      context,
      nextCurrent,
      [{
        snapshot: rawReceipts.get(nextOutputOwnership.imageId)?.source,
        identity: nextOutputOwnership.identity
      }],
      context.index.outputByGroup[nextCurrent.groupId],
      { deletionId, groupId: nextCurrent.groupId }
    );
    return;
  }
  for (const [groupId, outputPath] of Object.entries(outputByGroup)) {
    if (context.index.currentByGroup[groupId]) continue;
    const ownership = outputOwnershipByGroup[groupId];
    if (!ownership) continue;
    await removeOutputMirrorIfOwned(context, outputPath, [{
      snapshot: rawReceipts.get(ownership.imageId)?.source,
      identity: ownership.identity
    }]);
  }
};
