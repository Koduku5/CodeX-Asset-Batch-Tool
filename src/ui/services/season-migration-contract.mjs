export function validateSeasonMigrationPreview(value) {
  const text = (item) => typeof item === 'string' && item.length > 0;
  if (!value || value.version !== 2 || !text(value.projectId) || !/^[a-f0-9]{64}$/u.test(value.planHash)
    || !Number.isSafeInteger(value.seasonNumber) || value.seasonNumber < 1 || value.seasonNumber > 10000
    || !Array.isArray(value.assets) || value.assets.some((asset) => !asset
      || !['from', 'to', 'assetName', 'subject', 'form'].every((key) => text(asset[key])))
    || !Array.isArray(value.images) || value.images.some((image) => !image || !text(image.from) || !text(image.to))) {
    throw new Error('转换计划响应无效');
  }
  return value;
}
