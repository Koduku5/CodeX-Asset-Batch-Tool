import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { lstat, mkdir, open, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';

import { readGalleryBlob } from './blob-store.mjs';
import { GalleryServiceError, fail } from './errors.mjs';
import { syncGalleryDirectory } from './persistence.mjs';
import {
  assertSafePath,
  ensureSafeDirectory,
  readSafeJson,
  readVerifiedPng
} from './path-safety.mjs';
import { inspectPng } from './png.mjs';

export const GALLERY_THUMBNAIL_MAX_EDGE = 384;
const THUMBNAIL_VERSION = 1;
const MAX_THUMBNAIL_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BYTES = 16 * 1024;
const GENERATION_TIMEOUT_MS = 30_000;
const GENERATION_QUEUE_TIMEOUT_MS = 15_000;
const MAX_GENERATION_QUEUE = 100;
const MAX_GENERATION_CONCURRENCY = 2;
const MAX_THUMBNAIL_SOURCE_PIXELS = 40 * 1024 * 1024;
const LOCK_STALE_MS = 2 * 60 * 1000;
const LOCK_WAIT_ATTEMPTS = 1_200;
const LOCK_WAIT_MS = 25;

const PILLOW_PROGRAM = String.raw`
import io, sys
from PIL import Image
Image.MAX_IMAGE_PIXELS = 40 * 1024 * 1024
data = sys.stdin.buffer.read()
with Image.open(io.BytesIO(data)) as image:
    if image.format != "PNG":
        raise ValueError("source is not PNG")
    image.load()
    image.thumbnail((384, 384), Image.Resampling.LANCZOS, reducing_gap=3.0)
    if image.mode not in ("1", "L", "LA", "P", "RGB", "RGBA"):
        image = image.convert("RGBA")
    output = io.BytesIO()
    image.save(output, format="PNG", optimize=True, compress_level=9)
sys.stdout.buffer.write(output.getvalue())
`;

const safePythonProbeArguments = (program) => [
  '-I', '-c',
  "import site, sys; site.addsitedir(site.getusersitepackages()); exec(compile(sys.argv[1], '<ka-gallery-thumbnail>', 'exec'))",
  program
];

const pause = () => new Promise((resolve) => setTimeout(resolve, LOCK_WAIT_MS));

const pythonExecutable = () => {
  const configured = String(process.env.KA_PYTHON_RUNTIME ?? '').trim();
  if (configured) {
    if (!isAbsolute(configured)) {
      fail('GALLERY_THUMBNAIL_UNAVAILABLE', '图库缩略图 Python 运行时路径无效', { status: 503 });
    }
    return configured;
  }
  return process.platform === 'win32' ? 'python.exe' : 'python3';
};

export const generateThumbnailWithPillow = async (sourceBytes) => new Promise((resolve, reject) => {
  const child = spawn(pythonExecutable(), safePythonProbeArguments(PILLOW_PROGRAM), {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const stdout = [];
  const stderr = [];
  let stdoutLength = 0;
  let stderrLength = 0;
  let settled = false;
  const finish = (error, bytes = null) => {
    if (settled) return;
    settled = true;
    clearTimeout(timeout);
    if (error) reject(error);
    else resolve(bytes);
  };
  const timeout = setTimeout(() => {
    child.kill();
    finish(new GalleryServiceError('GALLERY_THUMBNAIL_TIMEOUT', '图库缩略图生成超时', { status: 503 }));
  }, GENERATION_TIMEOUT_MS);
  child.stdout.on('data', (chunk) => {
    stdoutLength += chunk.length;
    if (stdoutLength > MAX_THUMBNAIL_BYTES) {
      child.kill();
      finish(new GalleryServiceError('GALLERY_THUMBNAIL_INVALID', '图库缩略图输出过大', { status: 422 }));
      return;
    }
    stdout.push(chunk);
  });
  child.stderr.on('data', (chunk) => {
    if (stderrLength >= MAX_STDERR_BYTES) return;
    const accepted = chunk.subarray(0, MAX_STDERR_BYTES - stderrLength);
    stderrLength += accepted.length;
    stderr.push(accepted);
  });
  child.once('error', (error) => finish(new GalleryServiceError(
    'GALLERY_THUMBNAIL_UNAVAILABLE',
    '图库缩略图运行时不可用',
    { status: 503, cause: error }
  )));
  child.once('close', (code) => {
    if (code !== 0) {
      const detail = Buffer.concat(stderr).toString('utf8').trim().slice(0, 500);
      finish(new GalleryServiceError(
        'GALLERY_THUMBNAIL_FAILED',
        detail ? `图库缩略图生成失败：${detail}` : '图库缩略图生成失败',
        { status: 503 }
      ));
      return;
    }
    finish(null, Buffer.concat(stdout));
  });
  child.stdin.on('error', (error) => {
    if (error?.code !== 'EPIPE') finish(error);
  });
  child.stdin.end(sourceBytes);
});

const thumbnailRelativePath = (sha256) => (
  `.ka/state/gallery/thumbnails/v${THUMBNAIL_VERSION}/${sha256.slice(0, 2)}/${sha256}-w${GALLERY_THUMBNAIL_MAX_EDGE}.png`
);

const metadataRelativePath = (thumbnailPath) => `${thumbnailPath}.json`;

let activeGenerations = 0;
const generationQueue = [];
const singleFlights = new Map();

const releaseGenerationPermit = () => {
  activeGenerations -= 1;
  const next = generationQueue.shift();
  if (!next) return;
  clearTimeout(next.timer);
  activeGenerations += 1;
  next.resolve(() => releaseGenerationPermit());
};

const acquireGenerationPermit = async () => {
  if (activeGenerations < MAX_GENERATION_CONCURRENCY) {
    activeGenerations += 1;
    return () => releaseGenerationPermit();
  }
  if (generationQueue.length >= MAX_GENERATION_QUEUE) {
    fail('GALLERY_THUMBNAIL_BUSY', '图库缩略图生成队列已满', { status: 503 });
  }
  return new Promise((resolve, reject) => {
    const queued = { resolve, reject, timer: null };
    queued.timer = setTimeout(() => {
      const index = generationQueue.indexOf(queued);
      if (index >= 0) generationQueue.splice(index, 1);
      reject(new GalleryServiceError(
        'GALLERY_THUMBNAIL_BUSY',
        '图库缩略图生成队列等待超时',
        { status: 503 }
      ));
    }, GENERATION_QUEUE_TIMEOUT_MS);
    generationQueue.push(queued);
  });
};

const withGenerationPermit = async (operation) => {
  const release = await acquireGenerationPermit();
  try {
    return await operation();
  } finally {
    release();
  }
};

const expectedAspectRatio = (source) => source.width / source.height;

const validThumbnailSnapshot = (snapshot, source) => {
  if (snapshot.width > GALLERY_THUMBNAIL_MAX_EDGE
    || snapshot.height > GALLERY_THUMBNAIL_MAX_EDGE) return false;
  const ratio = snapshot.width / snapshot.height;
  return Math.abs(ratio - expectedAspectRatio(source)) <= Math.max(0.02, expectedAspectRatio(source) * 0.02);
};

const readCached = async (projectRoot, relativePath, source) => {
  try {
    const verified = await readVerifiedPng(projectRoot, relativePath);
    const metadata = await readSafeJson(
      projectRoot,
      join(projectRoot, ...metadataRelativePath(relativePath).split('/'))
    );
    const validMetadata = metadata
      && typeof metadata === 'object'
      && !Array.isArray(metadata)
      && Object.keys(metadata).sort().join('\0') === [
        'height', 'size', 'sourceSha256', 'thumbnailSha256', 'version', 'width'
      ].sort().join('\0')
      && metadata.version === THUMBNAIL_VERSION
      && metadata.sourceSha256 === source.sha256
      && metadata.thumbnailSha256 === verified.snapshot.sha256
      && metadata.size === verified.snapshot.size
      && metadata.width === verified.snapshot.width
      && metadata.height === verified.snapshot.height;
    return validMetadata && validThumbnailSnapshot(verified.snapshot, source)
      ? Object.freeze({ status: 'valid', verified })
      : Object.freeze({ status: 'corrupt', verified: null });
  } catch (error) {
    if (['GALLERY_IMAGE_NOT_FOUND', 'GALLERY_PATH_MISSING'].includes(error?.code)) {
      return Object.freeze({ status: 'missing', verified: null });
    }
    if (['INVALID_GALLERY_IMAGE', 'GALLERY_IMAGE_CHANGED', 'GALLERY_DATA_MISSING',
      'GALLERY_DATA_INVALID', 'GALLERY_DATA_UNSAFE', 'GALLERY_DATA_CHANGED'].includes(error?.code)) {
      return Object.freeze({ status: 'corrupt', verified: null });
    }
    throw error;
  }
};

const acquireLock = async (projectRoot, target, relativePath, source) => {
  const lockPath = `${target}.generate.lock`;
  for (let attempt = 0; attempt < LOCK_WAIT_ATTEMPTS; attempt += 1) {
    const cached = await readCached(projectRoot, relativePath, source);
    if (cached.status === 'valid') return { acquired: false, lockPath, cached };
    try {
      await mkdir(lockPath);
      await assertSafePath(projectRoot, lockPath, { type: 'directory' });
      return { acquired: true, lockPath, cached };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
    const info = await lstat(lockPath);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      fail('GALLERY_PATH_UNSAFE', '图库缩略图生成锁不安全', { status: 409 });
    }
    if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
      await rmdir(lockPath).catch((error) => {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error?.code)) throw error;
      });
    } else {
      await pause();
    }
  }
  fail('GALLERY_THUMBNAIL_BUSY', '图库缩略图正在生成，请稍后重试', { status: 503 });
};

const removeCorruptTarget = async (projectRoot, ...targets) => {
  for (const target of targets) {
    try {
      await assertSafePath(projectRoot, target, { type: 'file' });
      await rm(target);
    } catch (error) {
      if (!['ENOENT', 'GALLERY_PATH_MISSING'].includes(error?.code)) throw error;
    }
  }
};

const syncFile = async (target) => {
  const handle = await open(target, 'r+');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
};

const readOrCreateGalleryThumbnailInternal = async (
  projectRoot,
  source,
  { generate = generateThumbnailWithPillow } = {}
) => {
  if (typeof generate !== 'function') throw new TypeError('thumbnail generate must be a function');
  if (!source || !/^[a-f0-9]{64}$/u.test(source.sha256)
    || !Number.isSafeInteger(source.size) || source.size <= 0
    || !Number.isSafeInteger(source.width) || !Number.isSafeInteger(source.height)
    || source.width <= 0 || source.height <= 0) {
    fail('GALLERY_THUMBNAIL_INVALID_SOURCE', '图库缩略图源指纹无效', { status: 422 });
  }
  if (source.width * source.height > MAX_THUMBNAIL_SOURCE_PIXELS) {
    fail('GALLERY_THUMBNAIL_SOURCE_TOO_LARGE', '图库图片像素超出缩略图安全上限', { status: 422 });
  }
  const relativePathValue = thumbnailRelativePath(source.sha256);
  const target = join(projectRoot, ...relativePathValue.split('/'));
  const metadataTarget = join(projectRoot, ...metadataRelativePath(relativePathValue).split('/'));
  await ensureSafeDirectory(projectRoot, dirname(target));
  const cached = await readCached(projectRoot, relativePathValue, source);
  if (cached.status === 'valid') return cached.verified;
  const lock = await acquireLock(projectRoot, target, relativePathValue, source);
  if (!lock.acquired) return lock.cached.verified;
  const temporary = join(dirname(target), `.${randomUUID()}.tmp`);
  const metadataTemporary = `${temporary}.json`;
  try {
    const sourceBlob = await readGalleryBlob(projectRoot, source);
    let bytes;
    try {
      bytes = Buffer.from(await withGenerationPermit(() => generate(sourceBlob.bytes)));
    } catch (error) {
      if (error instanceof GalleryServiceError) throw error;
      fail('GALLERY_THUMBNAIL_FAILED', '图库缩略图生成失败', { status: 503, cause: error });
    }
    let snapshot;
    try {
      snapshot = inspectPng(bytes, { label: '图库缩略图' });
    } catch (error) {
      fail('GALLERY_THUMBNAIL_INVALID', '图库缩略图输出不是安全 PNG', { status: 422, cause: error });
    }
    if (!validThumbnailSnapshot(snapshot, source)) {
      fail('GALLERY_THUMBNAIL_INVALID', '图库缩略图尺寸或比例无效', { status: 422 });
    }
    await writeFile(temporary, bytes, { flag: 'wx' });
    await writeFile(metadataTemporary, `${JSON.stringify({
      version: THUMBNAIL_VERSION,
      sourceSha256: source.sha256,
      thumbnailSha256: snapshot.sha256,
      size: snapshot.size,
      width: snapshot.width,
      height: snapshot.height
    }, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    await assertSafePath(projectRoot, temporary, { type: 'file' });
    await assertSafePath(projectRoot, metadataTemporary, { type: 'file' });
    await syncFile(temporary);
    await syncFile(metadataTemporary);
    const raced = await readCached(projectRoot, relativePathValue, source);
    if (raced.status === 'valid') return raced.verified;
    await removeCorruptTarget(projectRoot, target, metadataTarget);
    await rename(temporary, target);
    await rename(metadataTemporary, metadataTarget);
    await assertSafePath(projectRoot, target, { type: 'file' });
    await assertSafePath(projectRoot, metadataTarget, { type: 'file' });
    await syncGalleryDirectory(dirname(target));
    const installed = await readCached(projectRoot, relativePathValue, source);
    if (installed.status !== 'valid') {
      fail('GALLERY_THUMBNAIL_INVALID', '图库缩略图缓存写入后校验失败', { status: 409 });
    }
    return installed.verified;
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
    await rm(metadataTemporary, { force: true }).catch(() => {});
    await rmdir(lock.lockPath).catch(() => {});
  }
};

export const readOrCreateGalleryThumbnail = async (projectRoot, source, options) => {
  const normalizedRoot = process.platform === 'win32'
    ? String(projectRoot).toLowerCase()
    : String(projectRoot);
  const key = `${normalizedRoot}\0${source?.sha256}`;
  const existing = singleFlights.get(key);
  if (existing) return existing;
  const running = readOrCreateGalleryThumbnailInternal(projectRoot, source, options);
  singleFlights.set(key, running);
  try {
    return await running;
  } finally {
    if (singleFlights.get(key) === running) singleFlights.delete(key);
  }
};

export const withThumbnailGenerationPermitForTest = withGenerationPermit;

export const thumbnailCachePathForTest = thumbnailRelativePath;
