// Older workers persisted a binding's formal identity in external-image children.
// Recover the family from immutable ancestry, without rewriting any receipts.
export const restoreExternalRevisionFamilies = (receipts) => {
  const roots = new Map();
  const findRoot = (receipt) => {
    const chain = [];
    const seen = new Set();
    let current = receipt;
    let root = null;
    while (current && !seen.has(current.imageId)) {
      if (roots.has(current.imageId)) { root = roots.get(current.imageId); break; }
      seen.add(current.imageId);
      chain.push(current.imageId);
      if (current.originKind === 'external_import' && current.assetType === 'external') {
        root = current;
        break;
      }
      if (current.backend !== 'builtin' || !current.inputFingerprint
        || !['revision', 'prompt_redraw', 'derivation'].includes(current.originKind)) break;
      current = receipts.get(current.parentImageId);
    }
    for (const imageId of chain) roots.set(imageId, root);
    return root;
  };
  return new Map([...receipts].map(([imageId, receipt]) => {
    const root = findRoot(receipt);
    return [imageId, !root || root.assetKey === receipt.assetKey ? receipt : Object.freeze({
      ...receipt,
      assetKey: root.assetKey,
      assetId: root.assetId,
      assetName: root.assetName,
      assetType: root.assetType
    })];
  }));
};
