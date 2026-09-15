import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { screenplayStoragePaths } from '../../engine/scripts/lib/project-storage-layout.mjs';
import { readIdentityJson } from './asset-identity-storage.mjs';
import { ensureSafeDirectory, assertSafePath } from './gallery/path-safety.mjs';
import { resolveProjectScreenplayRoot } from './project-storage/layout.mjs';
import { productionDigest, productionRoot } from './production-workbench-storage.mjs';
import { writeJsonFileAtomic } from './storage/atomic-json-file.mjs';

export const PRODUCTION_WORKBENCH_CACHE_PROTOCOL = 2;
const rootFor = root => join(productionRoot(root), 'page-cache');
const generationsRoot = root => join(rootFor(root), 'generations');
const currentPath = root => join(rootFor(root), 'CURRENT.json');
const generationRoot = (root, buildId) => join(generationsRoot(root), buildId);
const manifestPath = (root, buildId) => join(generationRoot(root, buildId), 'manifest.json');
const blobPath = (root, kind, hash) => join(rootFor(root), 'blobs', kind, `${hash}.json`);
const evidencePath = (root, buildId, key, kind) => join(generationRoot(root, buildId), 'evidence', productionDigest(key), `${kind}.json`);
const authorityMemo = new Map();
const rebuilds = new Map();

const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

const authorityPaths = async root => {
  const screenplayRoot = await resolveProjectScreenplayRoot(root);
  const storage = screenplayStoragePaths(screenplayRoot);
  return [
    ['screenplaySource', storage.manifest], ['screenplayRun', storage.screenplayRunState],
    ['reviewRevision', storage.identityReviewCurrent], ['identitySeal', storage.identitySealCurrent],
    ['formalAssets', storage.formalAssets], ['externalRegistration', storage.externalAssetRegistration],
    ['worldOverview', storage.worldOverviewCurrent],
    ['importance', join(dirname(storage.formalAssets), 'directory-importance.json')],
    ['seriesUsage', join(screenplayRoot, 'asset-matching', 'season-usage.json')],
    ['productionEdits', join(productionRoot(root), 'current.json')]
  ];
};

const fileStat = async path => {
  try {
    const stat = await lstat(path, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink()) return { unsafe: true };
    return { path, dev: String(stat.dev), ino: String(stat.ino), size: String(stat.size),
      mtimeNs: String(stat.mtimeNs) };
  } catch (error) {
    if (error?.code === 'ENOENT') return { path, missing: true };
    throw error;
  }
};

export async function productionWorkbenchAuthorityBinding(root) {
  const sources = await authorityPaths(root);
  const stats = await Promise.all(sources.map(async ([name, path]) => ({ name, ...await fileStat(path) })));
  if (stats.some(item => item.unsafe)) throw new Error('工作台缓存依赖路径不安全');
  const statKey = productionDigest(stats);
  const memo = authorityMemo.get(root);
  if (memo?.statKey === statKey) return memo.binding;
  const files = {};
  for (const stat of stats) {
    files[stat.name] = stat.missing ? { missing: true }
      : { size: stat.size, sha256: sha256(await readFile(stat.path)) };
  }
  const binding = { protocol: PRODUCTION_WORKBENCH_CACHE_PROTOCOL,
    dependencies: files, digest: productionDigest(files) };
  authorityMemo.set(root, { statKey, binding });
  return binding;
}

const writeHashed = async (target, payload) => {
  await writeJsonFileAtomic(target, { ...payload, hash: productionDigest(payload) });
  return productionDigest(payload);
};

const writeBlob = async (root, kind, payload) => {
  const hash = productionDigest(payload);
  const target = blobPath(root, kind, hash);
  const existing = await readHashed(root, target, hash);
  if (existing) return hash;
  await ensureSafeDirectory(root, dirname(target));
  await assertSafePath(root, target, { type: 'file', mayBeMissing: true });
  await writeHashed(target, payload);
  return hash;
};

async function installPageCache(project, { index, workspaces, world }, { maybeFault, baseManifest = null,
  changedWorkspaceKeys = null } = {}) {
  const root = project.projectRoot;
  const authority = await productionWorkbenchAuthorityBinding(root);
  const buildId = randomUUID();
  const targetRoot = generationRoot(root, buildId);
  await ensureSafeDirectory(root, join(targetRoot, 'evidence'));
  await maybeFault?.('after_generation_created');
  const [indexHash, worldHash] = await Promise.all([
    writeBlob(root, 'index', index), writeBlob(root, 'world', world)
  ]);
  const workspaceFiles = {};
  const changed = changedWorkspaceKeys ? new Set(changedWorkspaceKeys) : null;
  const entries = Object.entries(workspaces);
  const pending = entries.filter(([key]) => !baseManifest?.workspaces?.[key] || changed?.has(key) !== false);
  for (const [key] of entries) {
    if (baseManifest?.workspaces?.[key] && changed?.has(key) === false) {
      workspaceFiles[key] = baseManifest.workspaces[key];
    }
  }
  for (let offset = 0; offset < pending.length; offset += 128) {
    const batch = pending.slice(offset, offset + 128);
    const hashes = await Promise.all(batch.map(([, workspace]) => writeBlob(root, 'workspace', workspace)));
    batch.forEach(([key], index) => { workspaceFiles[key] = { sha256: hashes[index] }; });
  }
  const manifest = { version: 1, protocol: PRODUCTION_WORKBENCH_CACHE_PROTOCOL,
    projectId: project.projectId, buildId, authority, createdAt: new Date().toISOString(),
    productionRevision: index.production?.revision ?? null,
    index: { sha256: indexHash }, world: { sha256: worldHash }, workspaces: workspaceFiles };
  await writeHashed(manifestPath(root, buildId), manifest);
  await maybeFault?.('after_manifest_written');
  const current = { version: 1, protocol: PRODUCTION_WORKBENCH_CACHE_PROTOCOL,
    projectId: project.projectId, buildId, authority };
  await ensureSafeDirectory(root, rootFor(root));
  await assertSafePath(root, currentPath(root), { type: 'file', mayBeMissing: true });
  await writeHashed(currentPath(root), current);
  await maybeFault?.('after_current_installed');
  return manifest;
}

export async function writeProductionWorkbenchPageCache(project, readModels, options = {}) {
  return installPageCache(project, readModels, options);
}

export async function writeProductionWorkbenchPageCacheDelta(project, readModels,
  { baseManifest, changedWorkspaceKeys = [] } = {}) {
  if (!baseManifest || baseManifest.protocol !== PRODUCTION_WORKBENCH_CACHE_PROTOCOL
    || baseManifest.projectId !== project.projectId || !baseManifest.workspaces) {
    return installPageCache(project, readModels);
  }
  return installPageCache(project, readModels, { baseManifest, changedWorkspaceKeys });
}

const readHashed = async (root, target, expectedHash = null) => {
  const { value } = await readIdentityJson(root, target);
  if (!value) return null;
  const { hash, ...payload } = value;
  const actual = productionDigest(payload);
  return hash === actual && (!expectedHash || expectedHash === actual) ? payload : null;
};

export async function readProductionWorkbenchPageCache(project) {
  const current = await readHashed(project.projectRoot, currentPath(project.projectRoot));
  if (!current || current.version !== 1 || current.protocol !== PRODUCTION_WORKBENCH_CACHE_PROTOCOL
    || current.projectId !== project.projectId || typeof current.buildId !== 'string') return null;
  const authority = await productionWorkbenchAuthorityBinding(project.projectRoot);
  if (!same(current.authority, authority)) return null;
  const manifest = await readHashed(project.projectRoot,
    manifestPath(project.projectRoot, current.buildId));
  if (!manifest || manifest.version !== 1 || manifest.protocol !== PRODUCTION_WORKBENCH_CACHE_PROTOCOL
    || manifest.projectId !== project.projectId || manifest.buildId !== current.buildId
    || !same(manifest.authority, authority) || !manifest.index || !manifest.world || !manifest.workspaces) return null;
  return manifest;
}

export async function readProductionWorkbenchPageCacheIndex(project) {
  const manifest = await readProductionWorkbenchPageCache(project);
  return manifest ? readHashed(project.projectRoot,
    blobPath(project.projectRoot, 'index', manifest.index.sha256), manifest.index.sha256) : null;
}

export async function readProductionWorkbenchPageCacheWorld(project) {
  const manifest = await readProductionWorkbenchPageCache(project);
  return manifest ? readHashed(project.projectRoot,
    blobPath(project.projectRoot, 'world', manifest.world.sha256), manifest.world.sha256) : null;
}

export async function readProductionWorkbenchPageCacheWorkspace(project, key) {
  const manifest = await readProductionWorkbenchPageCache(project);
  const entry = manifest?.workspaces?.[key];
  const cached = entry ? await readHashed(project.projectRoot,
    blobPath(project.projectRoot, 'workspace', entry.sha256), entry.sha256) : null;
  return cached ? { ...cached, productionRevision: manifest.productionRevision ?? null } : null;
}

export async function writeProductionWorkbenchPageCacheEvidence(project, key, kind, dataset) {
  const manifest = await readProductionWorkbenchPageCache(project);
  if (!manifest) return null;
  const payload = { ...dataset, cacheBuildId: manifest.buildId, authority: manifest.authority };
  const target = evidencePath(project.projectRoot, manifest.buildId, key, kind);
  await ensureSafeDirectory(project.projectRoot, dirname(target));
  await assertSafePath(project.projectRoot, target, { type: 'file', mayBeMissing: true });
  await writeHashed(target, payload);
  return payload;
}

export async function readProductionWorkbenchPageCacheEvidence(project, key, kind) {
  const manifest = await readProductionWorkbenchPageCache(project);
  if (!manifest) return null;
  const payload = await readHashed(project.projectRoot,
    evidencePath(project.projectRoot, manifest.buildId, key, kind));
  return payload?.cacheBuildId === manifest.buildId && same(payload.authority, manifest.authority)
    ? payload : null;
}

export async function coalesceProductionWorkbenchPageCacheRebuild(project, rebuild) {
  const key = project.projectRoot;
  const current = rebuilds.get(key);
  if (current) return current;
  const pending = Promise.resolve().then(rebuild).finally(() => {
    if (rebuilds.get(key) === pending) rebuilds.delete(key);
  });
  rebuilds.set(key, pending);
  return pending;
}

export const productionWorkbenchPageCacheRoot = rootFor;
