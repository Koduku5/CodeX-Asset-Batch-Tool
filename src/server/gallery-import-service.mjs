import { mkdir, open, realpath, rm } from 'node:fs/promises';
import path from 'node:path';

import {
  assertSafeOutputPath
} from '../../engine/scripts/lib/pipeline_runtime.mjs';
import {
  createImageInputNormalizer,
  ImageInputNormalizerError
} from './image-input-normalizer.mjs';
import { GALLERY_RELATIVE_ROOT, PROJECT_ID_PATTERN } from './gallery/constants.mjs';
import { fail, GalleryServiceError } from './gallery/errors.mjs';
import {
  findGalleryImportTarget,
  galleryImportTargetGeneration,
  loadGalleryImportCatalog,
  pageGalleryImportTargets,
  safeGalleryImportFilename
} from './gallery-import-target-service.mjs';

const IMPORT_ID = /^[a-f0-9]{32}$/u;
const assertProjectId = (value) => {
  if (typeof value !== 'string' || !PROJECT_ID_PATTERN.test(value)) {
    fail('INVALID_PROJECT_ID', '项目编号格式无效');
  }
  return value;
};

const projectRootFromResolution = async (value) => {
  const candidate = typeof value === 'string' ? value : value?.rootPath;
  if (typeof candidate !== 'string' || !path.isAbsolute(candidate)) {
    fail('PROJECT_ROOT_UNAVAILABLE', '项目运行目录不可用', { status: 503 });
  }
  try {
    return await realpath(candidate);
  } catch (error) {
    fail('PROJECT_ROOT_UNAVAILABLE', '项目运行目录不可读取', { status: 503, cause: error });
  }
};

const writeNormalized = async (bytes, target) => {
  const handle = await open(target, 'wx', 0o600);
  try {
    await handle.write(bytes);
    await handle.sync();
  } finally {
    await handle.close().catch(() => {});
  }
};

const rethrowNormalizationError = (error) => {
  if (!(error instanceof ImageInputNormalizerError)) throw error;
  if (error.reason === 'invalid-body') fail('INVALID_GALLERY_IMPORT_BODY', '导入图片上传内容不可读取');
  if (error.reason === 'empty') fail('EMPTY_GALLERY_IMPORT', '导入图片不能为空');
  if (error.reason === 'too-large') {
    fail('GALLERY_IMPORT_TOO_LARGE', '单张导入图片不能超过 20 MiB', { status: 413 });
  }
  if (error.reason === 'tool-start' || error.reason === 'runtime-unavailable') {
    throw new GalleryServiceError('GALLERY_IMPORT_TOOL_FAILED', '图库导入图片处理工具无法启动', {
      status: 503,
      cause: error
    });
  }
  if (error.reason === 'timeout' || error.reason === 'termination') {
    throw new GalleryServiceError('GALLERY_IMPORT_TOOL_TIMEOUT', '图库导入图片处理超时', {
      status: 503,
      cause: error
    });
  }
  fail('INVALID_GALLERY_IMPORT_IMAGE', '导入图片格式、尺寸或像素无效', { status: 422 });
};

export function createGalleryImportService({
  resolveProjectRoot,
  materializeProjectRuntime,
  galleryService,
  withGalleryMutationAdmission = async (_projectId, operation) => operation(),
  imageInputNormalizer = null
} = {}) {
  if (typeof resolveProjectRoot !== 'function'
    || typeof materializeProjectRuntime !== 'function'
    || !galleryService
    || typeof galleryService.list !== 'function'
    || typeof galleryService.importExternalImage !== 'function'
    || typeof galleryService.bindExternalAsset !== 'function'
    || typeof galleryService.unbindExternalAsset !== 'function'
    || typeof withGalleryMutationAdmission !== 'function') {
    throw new TypeError('图库导入服务依赖无效');
  }
  const normalizer = imageInputNormalizer ?? createImageInputNormalizer({ materializeProjectRuntime });
  if (typeof normalizer?.normalize !== 'function') {
    throw new TypeError('imageInputNormalizer must provide normalize');
  }

  const contextFor = async (projectId) => {
    const id = assertProjectId(projectId);
    const projectRoot = await projectRootFromResolution(await resolveProjectRoot(id));
    return { id, projectRoot };
  };

  const catalogFor = async (context) => loadGalleryImportCatalog({
    projectRoot: context.projectRoot
  });

  const listImportTargets = async ({
    projectId, query, assetType, limit, offset, expectedGeneration = null
  } = {}) => {
    const context = await contextFor(projectId);
    const [catalog, gallery] = await Promise.all([
      catalogFor(context),
      galleryService.list({ projectId: context.id })
    ]);
    const imageAssetKeys = new Set(gallery.assets.map((asset) => `${asset.assetType}:${asset.assetId}`));
    const generation = galleryImportTargetGeneration({
      catalog,
      galleryAssets: gallery.assets
    });
    const page = pageGalleryImportTargets({
      projectId: context.id,
      catalog,
      query,
      assetType,
      limit,
      offset,
      imageAssetKeys,
      generation,
      expectedGeneration
    });
    const galleryEmpty = gallery.assets.length === 0;
    return Object.freeze({
      ...page,
      importPolicy: Object.freeze({
        galleryEmpty,
        allowExternal: true,
        allowBound: catalog.status === 'available',
        defaultMode: 'external'
      })
    });
  };

  const importImage = async ({
    projectId,
    filename,
    importId,
    mode,
    targetAssetType,
    targetAssetId,
    stream
  } = {}) => {
    const context = await contextFor(projectId);
    const source = safeGalleryImportFilename(filename);
    const normalizedImportId = typeof importId === 'string' ? importId.trim().toLowerCase() : '';
    if (!IMPORT_ID.test(normalizedImportId)) {
      fail('INVALID_GALLERY_IMPORT_ID', 'importId 必须是 32 位小写十六进制字符串');
    }
    if (!['external', 'bound'].includes(mode)) {
      fail('INVALID_GALLERY_IMPORT_MODE', '图库导入模式无效');
    }
    const catalog = await catalogFor(context);
    const target = mode === 'bound'
      ? findGalleryImportTarget(catalog, { assetType: targetAssetType, assetId: targetAssetId })
      : null;

    let normalized;
    try {
      normalized = await normalizer.normalize({
        projectId: context.id,
        projectRoot: context.projectRoot,
        sourceName: source.name,
        stream
      });
    } catch (error) {
      rethrowNormalizationError(error);
    }
    const staging = path.join(context.projectRoot, ...GALLERY_RELATIVE_ROOT, 'import-staging');
    await assertSafeOutputPath(context.projectRoot, staging, { targetMayBeMissing: true });
    await mkdir(staging, { recursive: true });
    await assertSafeOutputPath(context.projectRoot, staging);
    const nonce = `${normalizedImportId}-${process.pid}-${Date.now()}`;
    const normalizedPath = path.join(staging, `normalized-${nonce}.png`);
    try {
      await writeNormalized(normalized.bytes, normalizedPath);
      const normalizedRelativePath = path.relative(context.projectRoot, normalizedPath)
        .split(path.sep).join('/');
      return await withGalleryMutationAdmission(context.id, () => (
        galleryService.importExternalImage({
          projectId: context.id,
          importId: normalizedImportId,
          sourceName: source.name,
          normalizedSourcePath: normalizedRelativePath,
          target
        })
      ));
    } finally {
      await rm(normalizedPath, { force: true }).catch(() => {});
    }
  };

  const bindExternalAsset = async ({
    projectId, externalAssetId, targetAssetType, targetAssetId
  } = {}) => {
    const context = await contextFor(projectId);
    const catalog = await catalogFor(context);
    const target = findGalleryImportTarget(catalog, {
      assetType: targetAssetType,
      assetId: targetAssetId
    });
    return withGalleryMutationAdmission(context.id, () => galleryService.bindExternalAsset({
      projectId: context.id, externalAssetId, target
    }));
  };

  const unbindExternalAsset = async ({ projectId, externalAssetId } = {}) => {
    assertProjectId(projectId);
    return withGalleryMutationAdmission(projectId, () => (
      galleryService.unbindExternalAsset({ projectId, externalAssetId })
    ));
  };

  return Object.freeze({
    listImportTargets,
    importImage,
    bindExternalAsset,
    unbindExternalAsset
  });
}
