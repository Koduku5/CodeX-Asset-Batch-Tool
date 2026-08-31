import { createHash } from 'node:crypto';
import { extname, join, relative, sep } from 'node:path';

import {
  IMAGE_OUTPUT_RELATIVE_ROOT,
  RECEIPTS_RELATIVE_ROOT,
  SHEET_TO_TYPE,
  TYPE_DIRECTORIES,
  galleryAssetIdMatchesType
} from './constants.mjs';
import { installGalleryBlob } from './blob-store.mjs';
import { GalleryServiceError } from './errors.mjs';
import { listSafeFiles } from './persistence.mjs';
import { cleanText, isObject, makeAssetKey, makeImportedImageId, normalizeReceipt } from './receipt-contracts.mjs';
import { normalizeProjectRelativePath, readSafeJson, readVerifiedPng } from './path-safety.mjs';
import { resolveProjectScreenplayRoot } from '../project-storage/layout.mjs';
import { screenplayStoragePaths } from '../../../engine/scripts/lib/project-storage-layout.mjs';
import { mapWithConcurrency } from './async-pool.mjs';
import { galleryNamespaceKey } from './stable-output-paths.mjs';
import { trashOutputOrigins } from './lifecycle-state.mjs';

const toRelativePath = (projectRoot, target) => relative(projectRoot, target).split(sep).join('/');

const readOptionalMetadata = async (projectRoot, target) => {
  try {
    return await readSafeJson(projectRoot, target, { optional: true });
  } catch (error) {
    if (error instanceof GalleryServiceError && [
      'GALLERY_DATA_INVALID',
      'GALLERY_DATA_UNSAFE',
      'GALLERY_DATA_CHANGED'
    ].includes(error.code)) return null;
    throw error;
  }
};

const normalizeQueuePath = (value) => {
  try {
    return normalizeProjectRelativePath(value);
  } catch {
    return '';
  }
};

const preserveMeaningfulPrompt = (value) => (
  typeof value === 'string' && value.trim() ? value : ''
);

const loadGenerationMetadata = async (projectRoot) => {
  const screenplayRoot = await resolveProjectScreenplayRoot(projectRoot);
  const storage = screenplayStoragePaths(screenplayRoot);
  const [queue, progress] = await Promise.all([
    readOptionalMetadata(projectRoot, storage.imageQueue),
    readOptionalMetadata(projectRoot, storage.imageProgress)
  ]);
  const progressItems = isObject(progress?.items) ? progress.items : {};
  const byOutputPath = new Map();
  for (const item of Array.isArray(queue?.items) ? queue.items : []) {
    if (!isObject(item)) continue;
    const outputPath = normalizeQueuePath(item.outputPath);
    const outputNamespace = galleryNamespaceKey(outputPath);
    if (!outputPath || byOutputPath.has(outputNamespace)) continue;
    const state = isObject(progressItems[item.key]) ? progressItems[item.key] : null;
    const stateOutput = normalizeQueuePath(state?.outputPath);
    const completed = state?.status === 'completed'
      && (!stateOutput || stateOutput === outputPath)
      && (!cleanText(state?.inputFingerprint)
        || !cleanText(item.inputFingerprint)
        || state.inputFingerprint === item.inputFingerprint);
    byOutputPath.set(outputNamespace, {
      completed,
      assetId: cleanText(item.assetId),
      assetName: cleanText(item.assetName),
      assetType: SHEET_TO_TYPE[cleanText(item.sheetName)] ?? '',
      prompt: completed ? preserveMeaningfulPrompt(item.prompt) : '',
      backend: completed && ['builtin', 'api'].includes(state?.backend) ? state.backend : 'imported',
      createdAt: completed && Number.isFinite(Date.parse(state?.updatedAt))
        ? new Date(state.updatedAt).toISOString()
        : null
    });
  }
  return byOutputPath;
};

const fallbackAsset = ({ type, filename, relativePath }) => {
  const stem = filename.slice(0, -extname(filename).length);
  const separator = stem.indexOf('_');
  const candidateId = separator > 0 ? stem.slice(0, separator) : '';
  if (galleryAssetIdMatchesType(type, candidateId)) {
    return { assetId: candidateId, assetName: cleanText(stem.slice(separator + 1)) || candidateId };
  }
  const digest = createHash('sha256').update(relativePath).digest('hex').slice(0, 16);
  return { assetId: `legacy-${digest}`, assetName: cleanText(stem) || '未命名资产' };
};

export const scanHistoricalImages = async (
  projectRoot,
  {
    beforeWrite = null,
    trashEntries = [],
    suppressedOutputPaths = new Set(),
    isImageIdSuppressed = () => false
  } = {}
) => {
  const generationByPath = await loadGenerationMetadata(projectRoot);
  const trashedReceipts = new Map();
  for (const entry of trashEntries) {
    if (Object.values(entry.outputByGroup ?? {}).length || (entry.versions?.length ?? 0)) continue;
    for (const imageId of entry.imageIds) {
      const raw = await readSafeJson(
        projectRoot,
        join(projectRoot, ...RECEIPTS_RELATIVE_ROOT, `${imageId}.json`),
        { optional: true }
      );
      if (raw !== null) trashedReceipts.set(imageId, normalizeReceipt(raw));
    }
  }
  const trashOriginNamespaces = trashEntries.map((entry) => ({
    assetKey: entry.assetKey,
    namespaces: new Set(trashOutputOrigins(entry, trashedReceipts).map(galleryNamespaceKey))
  }));
  const suppressedNamespaces = new Set(
    [...suppressedOutputPaths].map(galleryNamespaceKey)
  );
  const candidates = [];
  const directories = await Promise.all(Object.entries(TYPE_DIRECTORIES).map(async (
    [assetType, directoryName]
  ) => {
    // 外部资产只允许通过带 importId 的显式导入事务进入图库。扫描目录时
    // 忽略它，既避免崩溃后的暂存镜像被误认成历史图，也避免回收站图片复活。
    if (assetType === 'external') return [];
    const directory = join(projectRoot, ...IMAGE_OUTPUT_RELATIVE_ROOT, directoryName);
    const files = await listSafeFiles(projectRoot, directory, { optional: true });
    return files
      .filter((file) => extname(file.name).toLowerCase() === '.png')
      .map((file) => ({ assetType, file }));
  }));
  for (const files of directories) candidates.push(...files);

  const receipts = await mapWithConcurrency(candidates, 4, async ({ assetType, file }) => {
    const sourcePath = toRelativePath(projectRoot, file.path);
    const sourceNamespace = galleryNamespaceKey(sourcePath);
    const matched = generationByPath.get(sourceNamespace);
    if (matched && !matched.completed) return null;
    const matchedAsset = matched
      && matched.assetType === assetType
      && matched.assetId
      && matched.assetName
      ? { assetId: matched.assetId, assetName: matched.assetName }
      : null;
    const asset = matchedAsset ?? fallbackAsset({
      type: assetType,
      filename: file.name,
      relativePath: sourcePath
    });
    const assetKey = makeAssetKey(assetType, asset.assetId);
    const suppressedByTrash = trashOriginNamespaces.some((entry) => (
      entry.assetKey === assetKey && entry.namespaces.has(sourceNamespace)
    ));
    if (suppressedByTrash || suppressedNamespaces.has(sourceNamespace)) return null;
    let verified;
    try {
      verified = await readVerifiedPng(projectRoot, sourcePath);
    } catch (error) {
      if (['INVALID_GALLERY_IMAGE', 'GALLERY_IMAGE_CHANGED'].includes(error?.code)) return null;
      throw error;
    }
    const historicalImageId = makeImportedImageId({
      assetKey,
      sha256: verified.snapshot.sha256
    });
    if (isImageIdSuppressed(historicalImageId)) return null;
    const blob = await installGalleryBlob(
      projectRoot,
      sourcePath,
      verified.snapshot,
      { beforeWrite }
    );
    return normalizeReceipt({
      version: 2,
      imageId: historicalImageId,
      ...asset,
      assetType,
      parentImageId: null,
      backend: matched?.backend ?? 'imported',
      prompt: matched?.prompt ?? '',
      promptSource: matched?.prompt ? 'reconstructed' : 'unavailable',
      revisionInstruction: '',
      storedStatus: 'current',
      blobPath: blob.blobPath,
      source: { path: sourcePath, ...verified.snapshot },
      createdAt: matched?.createdAt ?? new Date(verified.mtimeMs).toISOString()
    }, { snapshot: verified.snapshot });
  });
  return receipts.filter(Boolean);
};
