export const WORKBENCH_ASSET_TYPES = Object.freeze([
  Object.freeze({ key: 'characters', label: '角色', snapshotKey: 'characters' }),
  Object.freeze({ key: 'creatures', label: '生物', snapshotKey: 'creatures' }),
  Object.freeze({ key: 'extras', label: '群演', snapshotKey: 'crowds' }),
  Object.freeze({ key: 'scenes', label: '场景', snapshotKey: 'scenes' }),
  Object.freeze({ key: 'props', label: '道具', snapshotKey: 'props' }),
]);

const safeCount = (value) => Number.isSafeInteger(value) && value >= 0 ? value : 0;

export function deriveWorkbenchAssetCompletion(galleryState, assetCounts) {
  const totals = assetCounts && typeof assetCounts === 'object' && !Array.isArray(assetCounts)
    ? assetCounts
    : {};
  const completedByType = Object.fromEntries(WORKBENCH_ASSET_TYPES.map(({ key }) => [key, 0]));
  const validTypes = new Set(WORKBENCH_ASSET_TYPES.map(({ key }) => key));
  const assets = Array.isArray(galleryState?.assets) ? galleryState.assets : [];

  for (const asset of assets) {
    const type = String(asset?.assetType ?? '');
    if (!validTypes.has(type)) continue;
    if (typeof asset?.currentImageId !== 'string' || asset.currentImageId.length === 0) continue;
    completedByType[type] += 1;
  }

  const categories = WORKBENCH_ASSET_TYPES.map(({ key, label, snapshotKey }) => {
    const total = safeCount(totals[snapshotKey]);
    const completed = Math.min(total, safeCount(completedByType[key]));
    return Object.freeze({ key, label, total, completed });
  });
  const total = categories.reduce((sum, item) => sum + item.total, 0);
  const completed = categories.reduce((sum, item) => sum + item.completed, 0);
  const percent = total > 0 ? Math.round((completed / total) * 100) : 0;

  return Object.freeze({
    categories: Object.freeze(categories),
    completed,
    percent,
    total,
  });
}
