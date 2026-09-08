export function validateApiRevisionProgress(state) {
  if (state.backend !== 'api' || !['generating', 'completed', 'failed'].includes(state.status)
    || !/^[a-f0-9]{64}$/u.test(state.configurationId ?? '') || state.attempts < 1
    || typeof state.api !== 'object' || !state.api || Array.isArray(state.api)
    || Object.hasOwn(state, 'promptEvidenceVersion') || Object.hasOwn(state, 'workerClaimFence')) throw new Error('API 图片任务进度合同无效');
  if (state.status === 'completed' && (!state.file || !/^[a-f0-9]{64}$/u.test(state.file.sha256 ?? '')
    || !['size', 'width', 'height'].every((key) => Number.isSafeInteger(state.file[key]) && state.file[key] > 0)
    || !Number.isFinite(Date.parse(state.completedAt)) || !state.galleryReceiptPath)) throw new Error('API 完成任务缺少图片结算证据');
  if (state.status === 'failed' && (!state.error || typeof state.terminal !== 'boolean' || typeof state.retryable !== 'boolean')) throw new Error('API 失败任务状态无效');
  return state;
}
