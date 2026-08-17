import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { screenplayStoragePaths } from '../project-storage-layout.mjs';

const VALIDATION_INPUT_MANIFEST_VERSION = 3;
const manifestPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'asset_validation_inputs.json'
);

const isSafeRootRelativePath = (value) => {
  if (typeof value !== 'string' || !value.trim() || path.isAbsolute(value)) return false;
  const parts = value.split('/');
  return parts.every((part) => part && part !== '.' && part !== '..' && !part.includes('\\'));
};

export const fixedValidationInputPaths = async (screenplayRoot) => {
  let manifest;
  try {
    manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  } catch (error) {
    throw new Error(`资产校验输入清单无法读取：${error.message}`, { cause: error });
  }
  const keys = manifest && typeof manifest === 'object' && !Array.isArray(manifest)
    ? Object.keys(manifest).sort()
    : [];
  const relativePaths = manifest?.fixedScreenplayRelativePaths;
  if (
    JSON.stringify(keys) !== JSON.stringify(['fixedScreenplayRelativePaths', 'version'])
    || manifest.version !== VALIDATION_INPUT_MANIFEST_VERSION
    || !Array.isArray(relativePaths)
    || relativePaths.length === 0
    || relativePaths.some((value) => !isSafeRootRelativePath(value))
    || new Set(relativePaths).size !== relativePaths.length
  ) {
    throw new Error('资产校验输入清单结构、版本或路径无效');
  }
  const storage = screenplayStoragePaths(screenplayRoot);
  const actualByCanonicalPath = new Map([
    ['元数据/screenplay-manifest.json', storage.manifest],
    ['元数据/阅读进度.json', storage.readingProgress],
    ['待确认/记录.json', storage.pendingRecords],
    ['世界观/分页进度.json', storage.worldPaginationProgress],
    ['世界观/总览.json', storage.worldOverview],
    ['视觉规格/回填进度.json', storage.visualSpecProgress],
    ...['世界观', '角色', '生物', '群演', '场景', '道具'].map((name) => [
      `累计记录/${name}记录.json`,
      path.join(storage.cumulativeRecords, `${name}记录.json`)
    ])
  ]);
  if (relativePaths.some((relative) => !actualByCanonicalPath.has(relative))) {
    throw new Error('资产校验输入清单包含未知逻辑路径');
  }
  return relativePaths.map((relative) => actualByCanonicalPath.get(relative));
};
