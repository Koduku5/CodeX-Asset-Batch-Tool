import { lstat } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { validateProductOutputOwnership } from '../../../engine/scripts/lib/image-revision/product-output-ownership.mjs';
import { readAssetAliases, projectAliasedSource } from './asset-aliases.mjs';

import { installGalleryBlob, readGalleryBlob } from './blob-store.mjs';
import { GalleryServiceError, fail } from './errors.mjs';
import { listSafeFiles } from './persistence.mjs';
import { fileIdentity, sameFileIdentity } from './publication-identity.mjs';
import { normalizeReceipt } from './receipt-contracts.mjs';
import { readSafeJson } from './path-safety.mjs';
import { mapWithConcurrency } from './async-pool.mjs';
import { restoreExternalRevisionFamilies } from './external-revision-identity.mjs';

const readReceiptFile = async (
  projectRoot,
  file,
  { beforeWrite = null, strict = false, verifyBlob = true, includeOwnership = false } = {}
) => {
  if (!file.name.endsWith('.json')) return null;
  const receiptIdentity = includeOwnership
    ? fileIdentity(await lstat(file.path, { bigint: true }))
    : null;
  let raw;
  try {
    raw = await readSafeJson(projectRoot, file.path);
    const normalized = projectAliasedSource(normalizeReceipt(raw), await readAssetAliases(projectRoot));
    if (file.name !== `${normalized.imageId}.json`) {
      fail('INVALID_GALLERY_RECEIPT', '图库回执文件名与 imageId 不一致', { status: 409 });
    }
    let integrityStatus = 'available';
    let blobIdentity = null;
    if (verifyBlob) {
      try {
        blobIdentity = (await readGalleryBlob(projectRoot, normalized.source)).identity;
      } catch (blobError) {
        if (blobError?.code !== 'GALLERY_IMAGE_NOT_FOUND') {
          if (['GALLERY_BLOB_CONFLICT', 'INVALID_GALLERY_IMAGE', 'GALLERY_IMAGE_CHANGED'].includes(blobError?.code)) {
            integrityStatus = 'corrupt';
          } else {
            throw blobError;
          }
        } else {
          try {
            blobIdentity = (await installGalleryBlob(
              projectRoot,
              normalized.source.path,
              normalized.source,
              { beforeWrite }
            )).identity;
          } catch (migrationError) {
            if (migrationError?.code === 'GALLERY_IMAGE_NOT_FOUND') integrityStatus = 'missing';
            else if (['GALLERY_BLOB_CONFLICT', 'INVALID_GALLERY_IMAGE', 'GALLERY_IMAGE_CHANGED'].includes(migrationError?.code)) {
              integrityStatus = 'corrupt';
            } else {
              throw migrationError;
            }
          }
        }
      }
    }
    const publication = normalized.imageOwner ? await readSafeJson(projectRoot,
      join(dirname(dirname(file.path)), 'product-output-ownership', `${normalized.imageId}.json`), { optional: true }) : null;
    const publishedSourceIdentity = publication ? validateProductOutputOwnership(publication, {
      imageId: normalized.imageId, outputPath: (normalized.storageSource ?? normalized.source).path,
      file: normalized.source
    }) : null;
    const receipt = Object.freeze({ ...normalized, integrityStatus, ...(publishedSourceIdentity ? { publishedSourceIdentity } : {}) });
    if (!includeOwnership) return receipt;
    const finalReceiptIdentity = fileIdentity(await lstat(file.path, { bigint: true }));
    if (!sameFileIdentity(receiptIdentity, finalReceiptIdentity)) {
      fail('GALLERY_DATA_CHANGED', '图库回执在校验期间发生变化', { status: 409 });
    }
    return Object.freeze({
      receipt,
      ownership: Object.freeze({
        receiptIdentity: finalReceiptIdentity,
        blobPath: normalized.blobPath,
        blobIdentity
      })
    });
  } catch (error) {
    if (!strict && error instanceof GalleryServiceError && [
      'INVALID_GALLERY_RECEIPT',
      'GALLERY_DATA_INVALID'
    ].includes(error.code)) return null;
    throw error;
  }
};

export const loadReceipts = async (
  projectRoot,
  paths,
  { beforeWrite = null, includeOwnership = false } = {}
) => {
  const files = await listSafeFiles(projectRoot, paths.receipts);
  const loaded = await mapWithConcurrency(files, 8, (file) => (
    readReceiptFile(projectRoot, file, { beforeWrite, includeOwnership })
  ));
  const receipts = new Map();
  const ownershipByImageId = {};
  for (const loadedReceipt of loaded) {
    if (!loadedReceipt) continue;
    const receipt = includeOwnership ? loadedReceipt.receipt : loadedReceipt;
    if (receipts.has(receipt.imageId)) {
      fail('GALLERY_RECEIPT_CONFLICT', '图库存在重复 imageId', { status: 409 });
    }
    receipts.set(receipt.imageId, receipt);
    if (includeOwnership) ownershipByImageId[receipt.imageId] = loadedReceipt.ownership;
  }
  const restored = restoreExternalRevisionFamilies(receipts);
  return includeOwnership
    ? Object.freeze({ receipts: restored, ownershipByImageId: Object.freeze(ownershipByImageId) })
    : restored;
};

export { readReceiptFile };
