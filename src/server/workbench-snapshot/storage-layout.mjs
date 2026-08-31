import { resolve } from 'node:path';
import { screenplayStoragePaths } from '../../../engine/scripts/lib/project-storage-layout.mjs';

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
  reading: '@screenplay/元数据/阅读进度.json',
  pending: '@screenplay/待确认/记录.json',
  worldPagination: '@screenplay/世界观/分页进度.json',
  worldOverview: '@screenplay/世界观/总览.json',
  assetCountProjection: '@screenplay/统计/资产拆分概览.json',
  formalAssets: '@screenplay/正式资产.json',
  externalAssetRegistration: '@screenplay/外部资产注册.json',
  visualSpecsProgress: '@screenplay/视觉规格/回填进度.json',
  workbook: '输出/剧本资产制表.xlsx',
  workbookReceipt: '@screenplay/交付/资产表范围.json',
  mainQueue: '@screenplay/出图/队列.json',
  mainProgress: '@screenplay/出图/进度.json',
  redrawQueue: '@screenplay/出图/批量重绘/队列.json',
  redrawProgress: '@screenplay/出图/批量重绘/进度.json',
  lock: '@screenplay/.runtime/locks/pipeline.json',
  executionLock: '@screenplay/.runtime/locks/execution.json',
  worldRecords: '@screenplay/累计记录/世界观记录.json',
  originals: '@screenplay/单集原文',
  analyses: '@screenplay/单集正式结果'
};
for (const [key, filename] of RECORD_TYPES) {
  files[`record_${key}`] = `@screenplay/累计记录/${filename}`;
}
export const WORKBENCH_FILES = Object.freeze(files);

const DIRECT_STORAGE_KEYS = Object.freeze({
  reading: 'readingProgress',
  pending: 'pendingRecords',
  worldPagination: 'worldPaginationProgress',
  worldOverview: 'worldOverview',
  assetCountProjection: 'assetCountProjection',
  formalAssets: 'formalAssets',
  externalAssetRegistration: 'externalAssetRegistration',
  visualSpecsProgress: 'visualSpecProgress',
  workbookReceipt: 'workbookScope',
  mainQueue: 'imageQueue',
  mainProgress: 'imageProgress',
  lock: 'pipelineLock',
  executionLock: 'executionLock',
  originals: 'episodeOriginals',
  analyses: 'episodeResults'
});

export const resolveWorkbenchScreenplayFile = (screenplayRoot, key) => {
  const storage = screenplayStoragePaths(screenplayRoot);
  if (DIRECT_STORAGE_KEYS[key]) return storage[DIRECT_STORAGE_KEYS[key]];
  if (key === 'redrawQueue') return resolve(storage.directoryRedraw, '队列.json');
  if (key === 'redrawProgress') return resolve(storage.directoryRedraw, '进度.json');
  if (key === 'worldRecords') return resolve(storage.cumulativeRecords, '世界观记录.json');
  const record = key.startsWith('record_')
    ? RECORD_TYPES.find(([recordKey]) => `record_${recordKey}` === key)
    : null;
  if (record) return resolve(storage.cumulativeRecords, record[1]);
  throw new Error(`未知剧本固定来源：${key}`);
};
