export const WORKBENCH_ASSET_TYPES = Object.freeze([
  Object.freeze({ key: 'characters', label: '角色', snapshotKey: 'characters' }),
  Object.freeze({ key: 'creatures', label: '生物', snapshotKey: 'creatures' }),
  Object.freeze({ key: 'extras', label: '群演', snapshotKey: 'crowds' }),
  Object.freeze({ key: 'scenes', label: '场景', snapshotKey: 'scenes' }),
  Object.freeze({ key: 'props', label: '道具', snapshotKey: 'props' }),
]);

const safeCount = (value) => Number.isSafeInteger(value) && value >= 0 ? value : 0;

const validTypes = new Set(WORKBENCH_ASSET_TYPES.map(({ key }) => key));
const assetKey = (asset) => `${String(asset?.assetType ?? '')}:${String(asset?.assetId ?? '')}`;

// Legacy asset cards may show a readable reference as their cover. Completion
// uses the style's adopted primary, never that presentation fallback.
export async function loadWorkbenchGallerySelection(adapter, projectId) {
  if (typeof adapter?.listPage === 'function') {
    const assets = [];
    let offset = 0;
    let expectedGeneration = null;
    for (let pageNumber = 0; pageNumber < 100_001; pageNumber += 1) {
      const page = await adapter.listPage({
        projectId,
        types: [...validTypes],
        query: '',
        limit: 100,
        offset,
        expectedGeneration
      });
      if (page?.projectId !== projectId || !Array.isArray(page.assets)) {
        throw new Error('图库资产分页响应无效');
      }
      assets.push(...page.assets.map((asset) => ({
        assetType: asset.assetType,
        assetId: asset.assetId,
        currentImageId: asset.currentImageId
      })));
      expectedGeneration = page.generation;
      const nextOffset = page?.page?.nextOffset;
      if (nextOffset === null) return { projectId, assets };
      if (!Number.isSafeInteger(nextOffset) || nextOffset <= offset) {
        throw new Error('图库资产分页响应无效');
      }
      offset = nextOffset;
    }
    throw new Error('图库资产数量超过界面安全上限');
  }
  const catalog = await adapter.listStyles({ projectId });
  return { projectId: catalog.projectId, assets: catalog.styles.map((style) => ({
    assetType: style.currentFormalBinding?.assetType ?? style.assetType,
    assetId: style.currentFormalBinding?.assetId ?? style.assetId,
    currentImageId: style.currentImageId,
  })) };
}

export async function loadWorkbenchFormalAssetTargets(adapter, projectId) {
  if (!adapter || typeof adapter.listImportTargets !== 'function'
    || typeof projectId !== 'string' || !projectId) {
    throw new TypeError('formal asset target dependencies are invalid');
  }
  const targets = [];
  const seen = new Set();
  let offset = 0;
  let expectedGeneration = null;
  for (let pageNumber = 0; pageNumber < 100_001; pageNumber += 1) {
    const page = await adapter.listImportTargets({
      projectId, limit: 100, offset, expectedGeneration
    });
    if (page?.catalogStatus === 'none') return Object.freeze([]);
    if (page?.catalogStatus !== 'available' || page?.catalogSource !== 'current-formal-assets'
      || !Array.isArray(page.targets)) {
      const error = new Error(page?.message || '当前正式资产 JSON 无法读取');
      error.code = 'CURRENT_FORMAL_ASSETS_UNAVAILABLE';
      throw error;
    }
    for (const target of page.targets) {
      const type = String(target?.assetType ?? '');
      const id = String(target?.assetId ?? '');
      const key = `${type}:${id}`;
      if (!validTypes.has(type) || !id || seen.has(key)) {
        const error = new Error('当前正式资产 JSON 含无效或重复资产身份');
        error.code = 'CURRENT_FORMAL_ASSETS_INVALID';
        throw error;
      }
      seen.add(key);
      targets.push(Object.freeze({ assetType: type, assetId: id }));
    }
    const nextOffset = page?.page?.nextOffset;
    expectedGeneration = page.generation;
    if (nextOffset === null) return Object.freeze(targets);
    if (!Number.isSafeInteger(nextOffset) || nextOffset <= offset) {
      const error = new Error('当前正式资产分页响应无效');
      error.code = 'CURRENT_FORMAL_ASSETS_INVALID';
      throw error;
    }
    offset = nextOffset;
  }
  const error = new Error('当前正式资产数量超过界面安全上限');
  error.code = 'CURRENT_FORMAL_ASSETS_LIMIT_EXCEEDED';
  throw error;
}

export function deriveWorkbenchAssetCompletion(galleryState, formalTargets) {
  const totalsByType = Object.fromEntries(WORKBENCH_ASSET_TYPES.map(({ key }) => [key, 0]));
  const completedByType = Object.fromEntries(WORKBENCH_ASSET_TYPES.map(({ key }) => [key, 0]));
  const formalKeys = new Set();
  for (const target of Array.isArray(formalTargets) ? formalTargets : []) {
    const type = String(target?.assetType ?? '');
    const id = String(target?.assetId ?? '');
    if (!validTypes.has(type) || !id) continue;
    const key = assetKey(target);
    if (formalKeys.has(key)) continue;
    formalKeys.add(key);
    totalsByType[type] += 1;
  }
  const assets = Array.isArray(galleryState?.assets) ? galleryState.assets : [];

  for (const asset of assets) {
    const type = String(asset?.assetType ?? '');
    if (!validTypes.has(type) || !formalKeys.has(assetKey(asset))) continue;
    if (typeof asset?.currentImageId !== 'string' || asset.currentImageId.length === 0) continue;
    completedByType[type] += 1;
  }

  const categories = WORKBENCH_ASSET_TYPES.map(({ key, label }) => {
    const total = safeCount(totalsByType[key]);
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
