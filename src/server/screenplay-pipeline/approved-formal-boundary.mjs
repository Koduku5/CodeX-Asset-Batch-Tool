import { isDeepStrictEqual } from 'node:util';

export const projectApprovedAssetIdentities = (approvedRevision) => (
  Array.isArray(approvedRevision?.assets)
    ? approvedRevision.assets.map((asset) => ({
        assetId: asset.assetId,
        category: asset.category,
        assetName: asset.assetName,
        scriptSetting: asset.scriptSetting,
        appearanceCount: asset.appearanceCount,
        sourceOrder: asset.sourceOrder
      }))
    : null
);

export const isPublishedCurrentFormalAssets = (document, approvedAssets) => {
  if (!Array.isArray(document?.assets) || !Array.isArray(approvedAssets)) return false;
  const identities = document.assets.map(({ productionNotes: _productionNotes, importance: _importance, ...asset }) => asset);
  return isDeepStrictEqual(identities, approvedAssets)
    && document.assets.every((asset) => (
      typeof asset.productionNotes === 'string' && asset.productionNotes.trim()
    ));
};
