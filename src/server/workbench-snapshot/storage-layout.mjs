export const MAX_SCREENPLAY_FILES = 256;

export const RECORD_TYPES = Object.freeze([
  ['characters', '角色记录.json'],
  ['creatures', '生物记录.json'],
  ['crowds', '群演记录.json'],
  ['scenes', '场景记录.json'],
  ['props', '道具记录.json']
]);

const files = {
  screenplays: '剧本',
  reading: '@screenplay/阅读进度.json',
  pending: '@screenplay/待确认记录.json',
  worldPagination: '@screenplay/世界观分页进度.json',
  worldOverview: '@screenplay/世界观总览.json',
  visualSpecsProgress: '@screenplay/视觉规格回填进度.json',
  workbook: '输出/剧本资产制表.xlsx',
  workbookReceipt: '@screenplay/资产表范围.json',
  mainQueue: '@screenplay/出图队列.json',
  mainProgress: '@screenplay/出图进度.json',
  redrawQueue: '@screenplay/批量重绘/队列.json',
  redrawProgress: '@screenplay/批量重绘/进度.json',
  lock: '@screenplay/.pipeline.lock',
  executionLock: '@screenplay/.pipeline.execution.lock',
  worldRecords: '@screenplay/累计记录/世界观记录.json',
  originals: '@screenplay/单集原文',
  analyses: '@screenplay/单集分析'
};
for (const [key, filename] of RECORD_TYPES) {
  files[`record_${key}`] = `@screenplay/累计记录/${filename}`;
}
export const WORKBENCH_FILES = Object.freeze(files);
