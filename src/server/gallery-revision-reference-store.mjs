import { spawn as nodeSpawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import {
  copyFile,
  mkdir,
  open,
  readFile,
  realpath,
  rm
} from 'node:fs/promises';
import path from 'node:path';

import {
  assertSafeOutputPath,
  readValidatedPngInfo,
  writeJsonAtomic
} from '../../engine/scripts/lib/pipeline_runtime.mjs';
import {
  ensureImageRevisionCache,
  getImageRevisionPaths
} from '../../engine/scripts/lib/image-revision/paths.mjs';
import { readProjectRootIdentity } from '../../engine/scripts/lib/image-revision/file-contracts.mjs';
import {
  canonicalSoftwareScriptsRoot,
  resolveSoftwareScriptFile
} from './software-runtime-layout.mjs';
import { MAX_REFERENCE_IMAGE_BYTES, MAX_REFERENCE_IMAGE_PIXELS } from './reference-image-store.mjs';

const IMAGE_ID = /^img-([a-f0-9]{64})$/u;
const EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.bmp', '.webp']);
const SAFE_ENV_KEYS = new Set([
  'ALLUSERSPROFILE', 'APPDATA', 'COMSPEC', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA',
  'OS', 'PATH', 'PATHEXT', 'PROGRAMDATA', 'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP', 'TMP',
  'USERPROFILE', 'WINDIR'
]);

export class GalleryRevisionReferenceStoreError extends Error {
  constructor(code, message, { status = 400, cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'GalleryRevisionReferenceStoreError';
    this.code = code;
    this.status = status;
  }
}

const fail = (code, message, options) => {
  throw new GalleryRevisionReferenceStoreError(code, message, options);
};

const safeFilename = (value) => {
  const name = typeof value === 'string' ? path.basename(value.trim()) : '';
  const extension = path.extname(name).toLowerCase();
  if (!name || name.length > 255 || !EXTENSIONS.has(extension) || /[\u0000-\u001f\u007f]/u.test(name)) {
    fail('INVALID_REVISION_REFERENCE_NAME', '图库返修参考图文件名或格式无效');
  }
  return { name, extension };
};

const rootFromResolution = async (resolution) => {
  const candidate = typeof resolution === 'string' ? resolution : resolution?.rootPath;
  if (typeof candidate !== 'string' || !path.isAbsolute(candidate)) {
    fail('REVISION_REFERENCE_PROJECT_UNAVAILABLE', '图库返修参考图项目根不可用', { status: 503 });
  }
  try {
    return await realpath(candidate);
  } catch (error) {
    fail('REVISION_REFERENCE_PROJECT_UNAVAILABLE', '图库返修参考图项目根不可读取', {
      status: 503,
      cause: error
    });
  }
};

const safeEnvironment = () => Object.fromEntries(Object.entries(process.env).filter(([key, value]) => (
  SAFE_ENV_KEYS.has(key.toUpperCase()) && typeof value === 'string'
)));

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
    child.once('error', (error) => rejectPromise(new GalleryRevisionReferenceStoreError(
      'REVISION_REFERENCE_TOOL_FAILED',
      '图库返修参考图处理工具无法启动',
      { status: 503, cause: error }
    )));
    child.once('close', (code) => {
      if (code === 0) resolvePromise();
      else rejectPromise(new GalleryRevisionReferenceStoreError(
        'INVALID_REVISION_REFERENCE_IMAGE',
        stderr.trim() ? '图库返修参考图格式、尺寸或像素无效' : '图库返修参考图无法规范化',
        { status: 422 }
      ));
    });
  });
};

const writeUpload = async (stream, target) => {
  if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
    fail('INVALID_REVISION_REFERENCE_BODY', '图库返修参考图上传内容不可读取');
  }
  const handle = await open(target, 'wx');
  let size = 0;
  try {
    for await (const chunk of stream) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > MAX_REFERENCE_IMAGE_BYTES) {
        fail('REVISION_REFERENCE_TOO_LARGE', '单张图库返修参考图不能超过 20 MiB', { status: 413 });
      }
      await handle.write(bytes);
    }
    if (size === 0) fail('EMPTY_REVISION_REFERENCE', '图库返修参考图不能为空');
    await handle.sync();
  } finally {
    await handle.close();
  }
};

const storagePaths = (paths) => {
  const root = path.join(paths.revisionCacheDir, 'references');
  return {
    root,
    blobs: path.join(root, 'blobs'),
    metadata: path.join(root, 'metadata'),
    staging: path.join(root, 'staging')
  };
};

const publicEntry = (entry) => Object.freeze({
  referenceId: entry.referenceId,
  sourceName: entry.sourceName,
  size: entry.size,
  sha256: entry.sha256,
  createdAt: entry.createdAt
});

const validateEntry = (entry, { referenceId, sourcePath, snapshot }) => {
  if (entry?.version !== 1 || entry.kind !== 'gallery-revision-reference'
    || entry.referenceId !== referenceId || entry.sha256 !== snapshot.sha256
    || entry.size !== snapshot.size || entry.sourcePath !== sourcePath
    || typeof entry.sourceName !== 'string' || !entry.sourceName.trim() || entry.sourceName.length > 255
    || typeof entry.createdAt !== 'string' || !Number.isFinite(Date.parse(entry.createdAt))) {
    fail('REVISION_REFERENCE_METADATA_INVALID', '图库返修参考图元数据无效', { status: 409 });
  }
  return entry;
};

export function createGalleryRevisionReferenceStore({
  resolveProjectRoot,
  materializeProjectRuntime,
  migrateProjectLayout = null,
  normalizeImage = null,
  spawnImpl = nodeSpawn,
  now = () => new Date()
} = {}) {
  if (typeof resolveProjectRoot !== 'function' || typeof materializeProjectRuntime !== 'function') {
    throw new TypeError('图库返修参考图项目依赖无效');
  }
  if (migrateProjectLayout !== null && typeof migrateProjectLayout !== 'function') {
    throw new TypeError('migrateProjectLayout must be a function');
  }
  const serial = new Map();
  const withProjectSerial = async (projectId, operation) => {
    const previous = serial.get(projectId) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(operation);
    serial.set(projectId, current);
    try { return await current; } finally {
      if (serial.get(projectId) === current) serial.delete(projectId);
    }
  };

  const contextFor = async (projectId, materialize = false) => {
    if (typeof projectId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(projectId)) {
      fail('INVALID_PROJECT_ID', '项目编号格式无效');
    }
    const projectRoot = await rootFromResolution(await resolveProjectRoot(projectId));
    if (migrateProjectLayout !== null) {
      const migration = await migrateProjectLayout(projectRoot);
      if (migration?.deferred) {
        fail('REVISION_REFERENCE_PROJECT_BUSY', '项目存储正在被活动任务占用，暂时无法访问图库参考图', {
          status: 409
        });
      }
    }
    const paths = await ensureImageRevisionCache(getImageRevisionPaths(projectRoot));
    const storage = storagePaths(paths);
    for (const directory of Object.values(storage)) {
      await assertSafeOutputPath(projectRoot, directory, { targetMayBeMissing: true });
      await mkdir(directory, { recursive: true });
      await assertSafeOutputPath(projectRoot, directory);
    }
    let scriptsRoot = null;
    if (materialize && !normalizeImage) {
      const runtime = await materializeProjectRuntime({ projectId });
      scriptsRoot = await canonicalSoftwareScriptsRoot(runtime?.scriptsRoot, { projectRoot });
    }
    return { projectId, projectRoot, paths, storage, scriptsRoot };
  };

  const importImage = ({ projectId, filename, stream }) => withProjectSerial(projectId, async () => {
    const source = safeFilename(filename);
    const context = await contextFor(projectId, true);
    const nonce = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const uploadPath = path.join(context.storage.staging, `upload-${nonce}${source.extension}`);
    const normalizedPath = path.join(context.storage.staging, `normalized-${nonce}.png`);
    let publishedPath = '';
    try {
      await writeUpload(stream, uploadPath);
      if (normalizeImage) {
        await normalizeImage({ source: uploadPath, destination: normalizedPath, projectRoot: context.projectRoot });
      } else {
        await runNormalizer({
          source: uploadPath,
          destination: normalizedPath,
          projectRoot: context.projectRoot,
          scriptsRoot: context.scriptsRoot,
          spawnImpl
        });
      }
      const snapshot = await readValidatedPngInfo(normalizedPath);
      if (!snapshot || snapshot.size > MAX_REFERENCE_IMAGE_BYTES) {
        fail('INVALID_REVISION_REFERENCE_IMAGE', '图库返修参考图规范化结果无效', { status: 422 });
      }
      const referenceId = `img-${snapshot.sha256}`;
      const blobDirectory = path.join(context.storage.blobs, snapshot.sha256.slice(0, 2));
      const blobPath = path.join(blobDirectory, `${snapshot.sha256}.png`);
      const metadataPath = path.join(context.storage.metadata, `${referenceId}.json`);
      const sourcePath = path.relative(context.projectRoot, blobPath).split(path.sep).join('/');
      await mkdir(blobDirectory, { recursive: true });
      try {
        await copyFile(normalizedPath, blobPath, fsConstants.COPYFILE_EXCL);
        publishedPath = blobPath;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
      }
      const stored = await readValidatedPngInfo(blobPath);
      if (!stored || stored.sha256 !== snapshot.sha256 || stored.size !== snapshot.size) {
        fail('REVISION_REFERENCE_CHANGED', '图库返修参考图内容校验失败', { status: 409 });
      }
      let entry;
      try {
        entry = JSON.parse(await readFile(metadataPath, 'utf8'));
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
        entry = {
          version: 1,
          kind: 'gallery-revision-reference',
          referenceId,
          sourceName: source.name,
          sourcePath,
          size: stored.size,
          sha256: stored.sha256,
          createdAt: now().toISOString()
        };
        await writeJsonAtomic(metadataPath, entry);
      }
      return publicEntry(validateEntry(entry, { referenceId, sourcePath, snapshot: stored }));
    } catch (error) {
      if (publishedPath) await rm(publishedPath, { force: true }).catch(() => {});
      throw error;
    } finally {
      await Promise.all([
        rm(uploadPath, { force: true }).catch(() => {}),
        rm(normalizedPath, { force: true }).catch(() => {})
      ]);
    }
  });

  const findSources = async ({ projectId, referenceIds }) => withProjectSerial(projectId, async () => {
    if (!Array.isArray(referenceIds) || referenceIds.length > 4) {
      fail('INVALID_REVISION_REFERENCES', '图库返修补充参考图编号无效');
    }
    const context = await contextFor(projectId);
    const rootIdentity = await readProjectRootIdentity(context.paths);
    const sources = new Map();
    for (const referenceId of referenceIds) {
      const match = typeof referenceId === 'string' ? referenceId.match(IMAGE_ID) : null;
      if (!match) continue;
      const metadataPath = path.join(context.storage.metadata, `${referenceId}.json`);
      let entry;
      try { entry = JSON.parse(await readFile(metadataPath, 'utf8')); } catch (error) {
        if (error?.code === 'ENOENT') continue;
        throw error;
      }
      if (entry?.sha256 !== match[1] || typeof entry.sourcePath !== 'string') {
        fail('REVISION_REFERENCE_METADATA_INVALID', '图库返修参考图元数据无效', { status: 409 });
      }
      const absolute = path.resolve(context.projectRoot, ...entry.sourcePath.split('/'));
      await assertSafeOutputPath(context.storage.blobs, absolute);
      const snapshot = await readValidatedPngInfo(absolute);
      if (!snapshot || snapshot.sha256 !== entry.sha256 || snapshot.size !== entry.size) {
        fail('REVISION_REFERENCE_CHANGED', '图库返修参考图内容已变化', { status: 409 });
      }
      validateEntry(entry, { referenceId, sourcePath: entry.sourcePath, snapshot });
      sources.set(referenceId, Object.freeze({
        projectRoot: context.projectRoot,
        rootIdentity,
        sourcePath: entry.sourcePath,
        imageId: referenceId,
        size: snapshot.size,
        sha256: snapshot.sha256,
        width: snapshot.width,
        height: snapshot.height
      }));
    }
    return sources;
  });

  const readImage = async ({ projectId, referenceId }) => {
    const sources = await findSources({ projectId, referenceIds: [referenceId] });
    const source = sources.get(referenceId);
    if (!source) fail('REVISION_REFERENCE_NOT_FOUND', '图库返修参考图不存在', { status: 404 });
    const bytes = await readFile(path.resolve(source.projectRoot, ...source.sourcePath.split('/')));
    return {
      bytes,
      etag: `"${source.sha256}"`,
      lastModified: null
    };
  };

  return Object.freeze({ importImage, findSources, readImage });
}
