import { join } from 'node:path';
import { readSafeJson } from './path-safety.mjs';

// Read-only transition for receipts made by the discontinued temporary-main
// workflow. Their bytes and lineage stay readable, but they cannot be adopted
// as a finished target design merely because the old receipt said "current".
export async function readLegacySeriesReferences(projectRoot) {
  const state = await readSafeJson(projectRoot, join(projectRoot, '.ka/state/series/production.json'), { optional: true });
  const migration = await readSafeJson(projectRoot, join(projectRoot, '.ka/state/series/migration.json'), { optional: true });
  return new Set([
    ...Object.values(state?.assets ?? {}).flatMap((asset) => [asset.temporaryImageId, asset.legacyReferenceImageId, asset.pendingImport?.temporary ? asset.pendingImport.imageId : null]),
    ...(migration?.version === 2 ? migration.plan.images.filter((image) => image.role === 'reference').map((image) => image.imageId) : [])
  ].filter(Boolean));
}
