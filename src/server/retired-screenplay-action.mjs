export const retiredScreenplayActionError = () => Object.assign(
  new Error('这份分析记录需要重新分析后才能继续；已有资产和图片仍保留。'),
  { code: 'SCREENPLAY_REANALYSIS_REQUIRED', status: 409 }
);
