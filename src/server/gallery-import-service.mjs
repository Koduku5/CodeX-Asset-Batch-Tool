import { spawn as nodeSpawn } from 'node:child_process';
import { mkdir, open, realpath, rm } from 'node:fs/promises';
import path from 'node:path';

import {
  assertSafeOutputPath,
  readValidatedPngInfo
} from '../../engine/scripts/lib/pipeline_runtime.mjs';
import { MAX_REFERENCE_IMAGE_BYTES, MAX_REFERENCE_IMAGE_PIXELS } from './reference-image-store.mjs';
import {
  canonicalSoftwareScriptsRoot,
  resolveSoftwareScriptFile
} from './software-runtime-layout.mjs';
import { GALLERY_RELATIVE_ROOT, PROJECT_ID_PATTERN } from './gallery/constants.mjs';
import { fail, GalleryServiceError } from './gallery/errors.mjs';
import {
  findGalleryImportTarget,
  loadGalleryImportCatalog,
  pageGalleryImportTargets,
  safeGalleryImportFilename
} from './gallery-import-target-service.mjs';

const IMPORT_ID = /^[a-f0-9]{32}$/u;
const SAFE_ENV_KEYS = new Set([
  'ALLUSERSPROFILE', 'APPDATA', 'COMSPEC', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA',
  'OS', 'PATH', 'PATHEXT', 'PROGRAMDATA', 'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP', 'TMP',
  'USERPROFILE', 'WINDIR'
]);

const safeEnvironment = () => Object.fromEntries(Object.entries(process.env).filter(([key, value]) => (
  SAFE_ENV_KEYS.has(key.toUpperCase()) && typeof value === 'string'
)));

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

const writeUpload = async (stream, target) => {
  if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
    fail('INVALID_GALLERY_IMPORT_BODY', '导入图片上传内容不可读取');
  }
  const handle = await open(target, 'wx', 0o600);
  let size = 0;
  try {
    for await (const raw of stream) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      size += chunk.length;
      if (size > MAX_REFERENCE_IMAGE_BYTES) {
        fail('GALLERY_IMPORT_TOO_LARGE', '单张导入图片不能超过 20 MiB', { status: 413 });
      }
      await handle.write(chunk);
    }
    if (!size) fail('EMPTY_GALLERY_IMPORT', '导入图片不能为空');
    await handle.sync();
  } finally {
    await handle.close().catch(() => {});
  }
};

const runNormalizer = async ({ source, destination, projectRoot, scriptsRoot, spawnImpl }) => {
  const powershellRunner = await resolveSoftwareScriptFile(scriptsRoot, ['commands', 'python.ps1']);
  const normalizer = await resolveSoftwareScriptFile(scriptsRoot, ['pipeline', 'normalize_reference_image.py']);
  await new Promise((resolvePromise, rejectPromise) => {
    const child = spawnImpl('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', powershellRunner,
      normalizer, source, destination, String(MAX_REFERENCE_IMAGE_BYTES), String(MAX_REFERENCE_IMAGE_PIXELS)
    ], {
      cwd: projectRoot,
      env: safeEnvironment(),
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe']
    });
    let stderr = '';
    child.stderr?.setEncoding?.('utf8');
    child.stderr?.on('data', (chunk) => { stderr = `${stderr}${String(chunk)}`.slice(-2048); });
    child.once('error', (error) => rejectPromise(new GalleryServiceError(
      'GALLERY_IMPORT_TOOL_FAILED',
      '图库导入图片处理工具无法启动',
      { status: 503, cause: error }
    )));
    child.once('close', (code) => {
      if (code === 0) resolvePromise();
      else rejectPromise(new GalleryServiceError(
        'INVALID_GALLERY_IMPORT_IMAGE',
        stderr.trim() ? '导入图片格式、尺寸或像素无效' : '导入图片无法规范化',
        { status: 422 }
      ));
    });
  });
};

export function createGalleryImportService({
  resolveProjectRoot,
  materializeProjectRuntime,
  galleryService,
  withGalleryMutationAdmission = async (_projectId, operation) => operation(),
  normalizeImage = null,
  spawnImpl = nodeSpawn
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

  const contextFor = async (projectId) => {
    const id = assertProjectId(projectId);
    const projectRoot = await projectRootFromResolution(await resolveProjectRoot(id));
    return { id, projectRoot };
  };

  const catalogFor = async (context) => loadGalleryImportCatalog({
    projectRoot: context.projectRoot
  });

  const listImportTargets = async ({ projectId, query, assetType, limit, offset } = {}) => {
    const context = await contextFor(projectId);
    const [catalog, gallery] = await Promise.all([
      catalogFor(context),
      galleryService.list({ projectId: context.id })
    ]);
    const imageAssetKeys = new Set(gallery.assets.map((asset) => `${asset.assetType}:${asset.assetId}`));
    const page = pageGalleryImportTargets({
      catalog,
      query,
      assetType,
      limit,
      offset,
      imageAssetKeys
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

    const runtime = normalizeImage ? null : await materializeProjectRuntime({
      projectId: context.id,
      projectRoot: context.projectRoot
    });
    const scriptsRoot = normalizeImage ? null : await canonicalSoftwareScriptsRoot(
      runtime?.scriptsRoot,
      { projectRoot: context.projectRoot }
    );
    const staging = path.join(context.projectRoot, ...GALLERY_RELATIVE_ROOT, 'import-staging');
    await assertSafeOutputPath(context.projectRoot, staging, { targetMayBeMissing: true });
    await mkdir(staging, { recursive: true });
    await assertSafeOutputPath(context.projectRoot, staging);
    const nonce = `${normalizedImportId}-${process.pid}-${Date.now()}`;
    const uploadPath = path.join(staging, `upload-${nonce}${source.extension}`);
    const normalizedPath = path.join(staging, `normalized-${nonce}.png`);
    try {
      await writeUpload(stream, uploadPath);
      if (normalizeImage) {
        await normalizeImage({
          source: uploadPath,
          destination: normalizedPath,
          projectRoot: context.projectRoot
        });
      } else {
        await runNormalizer({
          source: uploadPath,
          destination: normalizedPath,
          projectRoot: context.projectRoot,
          scriptsRoot,
          spawnImpl
        });
      }
      const snapshot = await readValidatedPngInfo(normalizedPath);
      if (!snapshot || snapshot.size > MAX_REFERENCE_IMAGE_BYTES
        || snapshot.width * snapshot.height > MAX_REFERENCE_IMAGE_PIXELS) {
        fail('INVALID_GALLERY_IMPORT_IMAGE', '导入图片规范化结果无效', { status: 422 });
      }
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
      await Promise.all([
        rm(uploadPath, { force: true }).catch(() => {}),
        rm(normalizedPath, { force: true }).catch(() => {})
      ]);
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
