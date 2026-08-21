import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import { CodexLocalRuntimeError } from './codex-local-runtime.mjs';

const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const MAX_CACHE_BYTES = 8 * 1024 * 1024;

const parseVersion = (value) => {
  const match = typeof value === 'string' ? VERSION_PATTERN.exec(value.trim()) : null;
  return match ? match.slice(1).map(Number) : null;
};

const compareVersions = (left, right) => {
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
};

const modelsCachePath = ({ environment, homeDirectory }) => {
  const configured = typeof environment?.CODEX_HOME === 'string'
    ? environment.CODEX_HOME.trim()
    : '';
  const codexHome = configured || join(homeDirectory, '.codex');
  return isAbsolute(codexHome) ? join(codexHome, 'models_cache.json') : null;
};

const readCacheVersion = (cachePath) => {
  if (!cachePath) return null;
  try {
    const info = lstatSync(cachePath);
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_CACHE_BYTES) return null;
    return JSON.parse(readFileSync(cachePath, 'utf8'))?.client_version ?? null;
  } catch {
    // Missing or malformed caches remain the CLI's responsibility. This guard only
    // blocks a known, unambiguous version inversion before parallel work begins.
    return null;
  }
};

export const assertCodexModelsCacheCompatible = ({
  bundledVersion,
  environment = process.env,
  homeDirectory = homedir(),
  cacheVersion = undefined
} = {}) => {
  const bundled = parseVersion(bundledVersion);
  if (!bundled) throw new TypeError('bundledVersion must be a stable semantic version');
  const writerText = cacheVersion === undefined
    ? readCacheVersion(modelsCachePath({ environment, homeDirectory }))
    : cacheVersion;
  const writer = parseVersion(writerText);
  if (!writer || compareVersions(writer, bundled) <= 0) return;
  throw new CodexLocalRuntimeError(
    'CODEX_MODELS_CACHE_INCOMPATIBLE',
    `Codex 模型缓存由更高版本 ${String(writerText).trim()} 写入，项目内置版本为 ${bundledVersion}；请更新应用后再继续任务`
  );
};
