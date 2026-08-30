export const trashEntryDto = (entry, receipts) => {
  const versions = entry.imageIds.map((imageId) => receipts.get(imageId)).filter(Boolean);
  const identityVersions = entry.versions;
  return Object.freeze({
    deletionId: entry.deletionId,
    scope: entry.scope,
    imageIds: entry.imageIds,
    previewImageId: versions[0]?.imageId ?? null,
    assetId: entry.assetId,
    assetName: entry.assetName,
    assetType: entry.assetType,
    originKinds: Object.freeze([...new Set(versions.map((receipt) => receipt.originKind))]),
    versionCount: versions.length,
    descendantCount: Math.max(0, entry.imageIds.length - 1),
    deletedAt: entry.deletedAt,
    purgeAt: entry.purgeAt,
    canRestore: versions.length === entry.imageIds.length
      && identityVersions.length === entry.imageIds.length,
    versions: Object.freeze(identityVersions.map((version) => Object.freeze({
      imageId: version.imageId,
      versionId: version.versionId,
      assetKey: version.assetKey,
      groupId: version.groupId,
      purpose: version.purpose,
      parentImageId: version.parentImageId,
      sourceImageId: version.sourceImageId,
      wasCurrent: version.wasCurrent
    })))
  });
};
