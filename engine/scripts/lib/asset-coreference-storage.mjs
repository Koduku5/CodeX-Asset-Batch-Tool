import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const specPath = join(dirname(fileURLToPath(import.meta.url)), 'asset_coreference_storage_layout.json');
const spec = JSON.parse(readFileSync(specPath, 'utf8'));

const segments = (value, label) => {
  if (!Array.isArray(value) || !value.length
    || value.some((segment) => typeof segment !== 'string' || !segment
      || segment === '.' || segment === '..' || /[/\\]/u.test(segment))) {
    throw new Error(`invalid coreference storage path: ${label}`);
  }
  return Object.freeze([...value]);
};

const rootSegments = segments([spec.root], 'root');
const configured = Object.freeze(Object.fromEntries(
  Object.entries(spec.paths).map(([key, value]) => [key, segments(value, key)])
));

export const coreferenceCachePaths = (cacheRoot) => {
  const root = join(resolve(cacheRoot), ...rootSegments);
  const target = (key) => join(root, ...configured[key]);
  return Object.freeze({
    root,
    candidates: target('candidates'),
    scoutInputs: target('scoutInputs'),
    scoutReceipts: target('scoutReceipts'),
    scoutManifest: target('scoutManifest'),
    resolverInputs: target('resolverInputs'),
    resolverReceipts: target('resolverReceipts'),
    resolverManifest: target('resolverManifest'),
    residualResolverInputs: target('residualResolverInputs'),
    residualResolverReceipts: target('residualResolverReceipts'),
    residualResolverManifest: target('residualResolverManifest'),
    aliasLedger: target('aliasLedger')
  });
};
