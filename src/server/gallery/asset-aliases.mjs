import { join } from 'node:path';
import { readSafeJson } from './path-safety.mjs';

export const assetAliasesPath = (root) => join(root, '.ka', 'state', 'gallery', 'asset-aliases.json');
export const readAssetAliases = async (root) => {
  const value = await readSafeJson(root, assetAliasesPath(root), { optional: true });
  if (!value) return { version: 1, assets: {}, paths: {} };
  if (value.version !== 1 || !value.assets || !value.paths
    || Object.entries(value.assets).some(([from, to]) => !/^[A-Z]+-\d{3,}(?:-EP\d+)?(?:-S\d+)?$/u.test(from)
      || !/^[A-Z]+-\d{3,}(?:-EP\d+)?-S\d{2,}$/u.test(to))) throw new Error('图库编号迁移映射无效');
  return value;
};

export const projectAliasedSource = (receipt, aliases) => {
  const path = aliases.paths[receipt.source.path];
  return path ? { ...receipt, storageSource: receipt.storageSource ?? receipt.source,
    source: { ...receipt.source, path } } : receipt;
};

export const projectAliasedAsset = (receipt, aliases) => {
  const id = aliases?.assets?.[receipt.assetId];
  return id ? { ...receipt, assetId: id, assetKey: `${receipt.assetType}:${id}` } : receipt;
};
