export const initialProgressiveImageState = (imageId) => Object.freeze({
  imageId,
  stage: 'thumbnail',
  originalRequested: false,
  previewError: null,
  originalError: null
});

export const reduceProgressiveImageState = (state, event) => {
  if (!event || event.imageId !== state.imageId) return state;
  if (event.type === 'preview-ready') return Object.freeze({
    ...state,
    stage: 'preview',
    originalRequested: true,
    previewError: null
  });
  if (event.type === 'preview-failed') return Object.freeze({
    ...state,
    originalRequested: true,
    previewError: event.message || '1600 像素预览读取失败'
  });
  if (event.type === 'original-ready') return Object.freeze({
    ...state,
    stage: 'original',
    originalError: null
  });
  if (event.type === 'original-failed') return Object.freeze({
    ...state,
    originalError: event.message || '原图读取失败'
  });
  return state;
};
