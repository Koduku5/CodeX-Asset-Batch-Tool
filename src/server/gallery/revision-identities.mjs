import { join } from 'node:path';
import { readSafeJson } from './path-safety.mjs';
import { writeJsonAtomic } from './persistence.mjs';
import { IMAGE_ID_PATTERN } from './constants.mjs';
import { fail } from './errors.mjs';
import { imageGroupIdForReceipt } from './service-contracts.mjs';

// Identity metadata only: no review/task states. Keep assigned numbers and deleted
// ancestor identities after receipt purge so surviving versions remain traceable.
export const preserveRevisionIdentities = async (projectRoot, paths, receipts, { beforeWrite } = {}) => {
  const target = join(paths.root, 'revision-identities.v1.json');
  const saved = await readSafeJson(projectRoot, target, { optional: true });
  if (saved && (saved.version !== 1 || !saved.images || typeof saved.images !== 'object' || Array.isArray(saved.images))) {
    fail('GALLERY_REVISION_IDENTITIES_INVALID', '返修版本标识记录无效', { status: 409 });
  }
  const images = { ...(saved?.images ?? {}) };
  const maxima = new Map();
  for (const [id, item] of Object.entries(images)) {
    if (!item || !IMAGE_ID_PATTERN.test(id) || !Number.isSafeInteger(item.number) || item.number < 0
      || typeof item.assetKey !== 'string' || typeof item.groupId !== 'string' || typeof item.deleted !== 'boolean') {
      fail('GALLERY_REVISION_IDENTITIES_INVALID', '返修版本标识记录无效', { status: 409 });
    }
    maxima.set(item.assetKey, Math.max(maxima.get(item.assetKey) ?? 0, item.number));
  }
  for (const receipt of [...receipts.values()].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.imageId.localeCompare(b.imageId))) {
    const assetKey = receipt.storageAssetKey ?? receipt.assetKey;
    const isRevision = ['revision', 'prompt_redraw'].includes(receipt.originKind);
    const number = images[receipt.imageId]?.number ?? (isRevision ? (maxima.get(assetKey) ?? 0) + 1 : 0);
    maxima.set(assetKey, Math.max(maxima.get(assetKey) ?? 0, number));
    images[receipt.imageId] = { assetKey, groupId: imageGroupIdForReceipt({ ...receipt, assetKey }), number, deleted: false };
  }
  const trash = await readSafeJson(projectRoot, paths.trash, { optional: true });
  for (const entry of trash?.entries ?? []) {
    for (const id of entry.imageIds) if (images[id]) images[id] = { ...images[id], deleted: true };
  }
  const next = { version: 1, images };
  if (JSON.stringify(saved) !== JSON.stringify(next)) await writeJsonAtomic(projectRoot, target, next, { beforeWrite });
  return images;
};
