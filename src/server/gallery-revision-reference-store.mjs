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
  createImageInputNormalizer,
  ImageInputNormalizerError
} from './image-input-normalizer.mjs';

const IMAGE_ID = /^img-([a-f0-9]{64})$/u;
const EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.bmp', '.webp']);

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

const writeNormalized = async (bytes, target) => {
  const handle = await open(target, 'wx', 0o600);
  try {
    await handle.write(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
};

const rethrowNormalizationError = (error) => {
  if (!(error instanceof ImageInputNormalizerError)) throw error;
  if (error.reason === 'invalid-body') {
    fail('INVALID_REVISION_REFERENCE_BODY', '图库返修参考图上传内容不可读取');
  }
  if (error.reason === 'empty') fail('EMPTY_REVISION_REFERENCE', '图库返修参考图不能为空');
  if (error.reason === 'too-large') {
    fail('REVISION_REFERENCE_TOO_LARGE', '单张图库返修参考图不能超过 20 MiB', { status: 413 });
  }
  if (error.reason === 'tool-start' || error.reason === 'runtime-unavailable') {
    fail('REVISION_REFERENCE_TOOL_FAILED', '图库返修参考图处理工具无法启动', {
      status: 503,
      cause: error
    });
  }
  if (error.reason === 'timeout' || error.reason === 'termination') {
    fail('REVISION_REFERENCE_TOOL_TIMEOUT', '图库返修参考图处理超时', {
      status: 503,
      cause: error
    });
  }
  fail('INVALID_REVISION_REFERENCE_IMAGE', '图库返修参考图格式、尺寸或像素无效', {
    status: 422,
    cause: error
  });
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
  imageInputNormalizer = null,
  now = () => new Date()
} = {}) {
  if (typeof resolveProjectRoot !== 'function' || typeof materializeProjectRuntime !== 'function') {
    throw new TypeError('图库返修参考图项目依赖无效');
  }
  if (migrateProjectLayout !== null && typeof migrateProjectLayout !== 'function') {
    throw new TypeError('migrateProjectLayout must be a function');
  }
  const normalizer = imageInputNormalizer ?? createImageInputNormalizer({ materializeProjectRuntime });
  if (typeof normalizer?.normalize !== 'function') {
    throw new TypeError('imageInputNormalizer must provide normalize');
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

  const contextFor = async (projectId) => {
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
    return { projectId, projectRoot, paths, storage };
  };

  const importImage = ({ projectId, filename, stream }) => withProjectSerial(projectId, async () => {
    const source = safeFilename(filename);
    const context = await contextFor(projectId);
    const nonce = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const normalizedPath = path.join(context.storage.staging, `normalized-${nonce}.png`);
    let publishedPath = '';
    try {
      let normalized;
      try {
        normalized = await normalizer.normalize({
          projectId,
          projectRoot: context.projectRoot,
          sourceName: source.name,
          stream
        });
      } catch (error) {
        rethrowNormalizationError(error);
      }
      await writeNormalized(normalized.bytes, normalizedPath);
      const snapshot = await readValidatedPngInfo(normalizedPath);
      if (!snapshot || snapshot.sha256 !== normalized.sha256 || snapshot.size !== normalized.size) {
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
      await rm(normalizedPath, { force: true }).catch(() => {});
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
