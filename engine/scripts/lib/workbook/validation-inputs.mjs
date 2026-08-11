import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VALIDATION_INPUT_MANIFEST_VERSION = 2;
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
  return relativePaths.map((relative) => path.join(screenplayRoot, ...relative.split('/')));
};
