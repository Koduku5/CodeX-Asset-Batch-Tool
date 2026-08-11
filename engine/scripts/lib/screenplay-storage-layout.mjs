import { lstat, readFile, realpath, readdir } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateScreenplayManifest } from './screenplay-manifest.mjs';

export class ScreenplayStorageLayoutError extends Error {
  constructor(message, cause = null) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ScreenplayStorageLayoutError';
  }
}

const specPath = join(dirname(fileURLToPath(import.meta.url)), 'screenplay_storage_layout.json');
const spec = JSON.parse(await readFile(specPath, 'utf8'));
export const SUPPORTED_SCREENPLAY_LAYOUT_VERSIONS = Object.freeze(
  Object.keys(spec.layouts).map(Number).sort((left, right) => left - right)
);
export const DEFAULT_SCREENPLAY_LAYOUT_VERSION = Number(spec.defaultLayoutVersion);
const lstatOrNull = async (target) => {
  try { return await lstat(target); } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new ScreenplayStorageLayoutError('剧本存储路径不可用', error);
  }
};
const inside = (root, target) => {
  const offset = relative(root, target);
  return offset && offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset);
};
const layoutRoot = (root, version) => {
  const parts = spec.layouts[String(version)];
  if (!Array.isArray(parts) || !parts.length || parts.some((part) => typeof part !== 'string' || !part)) {
    throw new ScreenplayStorageLayoutError(`不支持的剧本存储布局版本：${version}`);
  }
  const target = join(root, ...parts);
  if (!inside(root, target)) throw new ScreenplayStorageLayoutError('剧本存储目录越出项目根');
  return target;
};
const manifestVersion = async (root, expectedVersion) => {
  const target = join(root, spec.manifestFilename);
  const info = await lstatOrNull(target);
  if (!info) return null;
  if (!info.isFile() || info.isSymbolicLink()) throw new ScreenplayStorageLayoutError('剧本存储 manifest 不是普通文件');
  let value;
  try { value = JSON.parse(await readFile(target, 'utf8')); } catch (error) {
    throw new ScreenplayStorageLayoutError('剧本存储 manifest 无法读取', error);
  }
  try {
    validateScreenplayManifest(value, {
      protocolVersion: Number(spec.protocolVersion),
      owner: spec.manifestOwner,
      supportedLayoutVersions: SUPPORTED_SCREENPLAY_LAYOUT_VERSIONS,
      expectedLayoutVersion: expectedVersion
    });
  } catch {
    throw new ScreenplayStorageLayoutError('剧本存储 manifest 与所在目录版本不一致');
  }
  return expectedVersion;
};
const hasV2Evidence = async (root) => {
  const info = await lstatOrNull(root);
  if (!info) return false;
  if (!info.isDirectory() || info.isSymbolicLink()) throw new ScreenplayStorageLayoutError('剧本存储路径不是普通目录');
  return (await readdir(root)).length > 0;
};

export async function resolveScreenplayCacheRoot(projectRoot, { defaultLayoutVersion = null } = {}) {
  const declaredRoot = resolve(projectRoot);
  const rootInfo = await lstatOrNull(declaredRoot);
  if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink()) throw new ScreenplayStorageLayoutError('项目根不是普通目录');
  const root = await realpath(declaredRoot);
  if (await lstatOrNull(join(root, 'cache', spec.migrationJournalFilename))) {
    throw new ScreenplayStorageLayoutError('剧本存储布局迁移尚未完成');
  }
  const versions = SUPPORTED_SCREENPLAY_LAYOUT_VERSIONS;
  const roots = new Map(versions.map((version) => [version, layoutRoot(root, version)]));
  const manifested = [];
  for (const version of versions) if (await manifestVersion(roots.get(version), version)) manifested.push(version);
  if (manifested.length > 1) throw new ScreenplayStorageLayoutError('项目同时存在多套剧本存储 manifest');
  if (manifested.length) return roots.get(manifested[0]);

  const evidence = [];
  const legacyInfo = await lstatOrNull(roots.get(1));
  if (legacyInfo && (!legacyInfo.isDirectory() || legacyInfo.isSymbolicLink())) {
    throw new ScreenplayStorageLayoutError('旧版剧本存储路径不是普通目录');
  }
  if (legacyInfo) {
    for (const name of spec.legacyEvidence) {
      if (await lstatOrNull(join(roots.get(1), name))) { evidence.push(1); break; }
    }
  }
  if (roots.has(2) && await hasV2Evidence(roots.get(2))) evidence.push(2);
  if (evidence.length > 1) throw new ScreenplayStorageLayoutError('项目同时存在多套无 manifest 的剧本存储数据');
  if (evidence.length) return roots.get(evidence[0]);
  return layoutRoot(root, defaultLayoutVersion || DEFAULT_SCREENPLAY_LAYOUT_VERSION);
}

export function screenplayCacheLayoutVersion(projectRoot, cacheRoot) {
  const root = resolve(projectRoot);
  const selected = resolve(cacheRoot);
  for (const version of SUPPORTED_SCREENPLAY_LAYOUT_VERSIONS) {
    if (selected === layoutRoot(root, version)) return version;
  }
  throw new ScreenplayStorageLayoutError('剧本存储根不属于任何受支持的布局');
}
