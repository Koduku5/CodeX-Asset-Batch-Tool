const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join('|') === [...keys].sort().join('|');
export const validateGalleryExecutionSnapshot = (value) => {
  if (exact(value, ['backend']) && value.backend === 'builtin') return Object.freeze({ ...value });
  if (!exact(value, ['backend', 'configurationId', 'baseUrl', 'remoteProjectId', 'modelId', 'imageSize', 'aspectRatio', 'maxWorkers'])
    || value.backend !== 'api' || !/^[a-f0-9]{64}$/u.test(value.configurationId ?? '')
    || ![value.baseUrl, value.remoteProjectId, value.modelId].every((item) => typeof item === 'string' && item.trim() === item
      && item.length > 0 && item.length <= 2048 && !/[\u0000-\u001f]/u.test(item))
    || !['1K', '2K', '4K'].includes(value.imageSize)
    || !['1:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9', '21:9', '4:5', '5:4'].includes(value.aspectRatio)
    || !Number.isInteger(value.maxWorkers) || value.maxWorkers < 1 || value.maxWorkers > 16) {
    throw new Error('图库执行配置快照无效');
  }
  return Object.freeze({ ...value });
};
