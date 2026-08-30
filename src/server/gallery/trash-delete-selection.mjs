import { findReceipt } from './service-contracts.mjs';

export const deletionClosure = (index, rootImageId, scope) => {
  const root = findReceipt(index, rootImageId);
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
