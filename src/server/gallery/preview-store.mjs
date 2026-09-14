import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { lstat, mkdir, open, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';

import { readGalleryBlob } from './blob-store.mjs';
import { GalleryServiceError, fail } from './errors.mjs';
import { syncGalleryDirectory } from './persistence.mjs';
import { assertSafePath, ensureSafeDirectory, readSafeJson } from './path-safety.mjs';

export const GALLERY_PREVIEW_MAX_EDGE = 1600;
export const GALLERY_PREVIEW_SPEC = 'lossless-webp-v1';
const MAX_PREVIEW_BYTES = 64 * 1024 * 1024;
const MAX_SOURCE_PIXELS = 128 * 1024 * 1024;
const HUGE_SOURCE_PIXELS = 40 * 1024 * 1024;
const MAX_STDERR_BYTES = 16 * 1024;
const GENERATION_TIMEOUT_MS = 60_000;
const GENERATION_QUEUE_TIMEOUT_MS = 30_000;
const MAX_GENERATION_QUEUE = 100;
const LOCK_STALE_MS = 3 * 60 * 1000;
const LOCK_WAIT_ATTEMPTS = 2_400;
const LOCK_WAIT_MS = 25;

const PILLOW_PROGRAM = String.raw`
import io, sys
from PIL import Image, ImageOps
Image.MAX_IMAGE_PIXELS = 128 * 1024 * 1024
data = sys.stdin.buffer.read()
with Image.open(io.BytesIO(data)) as source:
    if source.format != "PNG":
        raise ValueError("source is not PNG")
    source.load()
    icc_profile = source.info.get("icc_profile")
    image = ImageOps.exif_transpose(source)
    image.thumbnail((1600, 1600), Image.Resampling.LANCZOS, reducing_gap=3.0)
    if image.mode not in ("RGB", "RGBA"):
        image = image.convert("RGBA" if "A" in image.getbands() or "transparency" in image.info else "RGB")
    output = io.BytesIO()
    options = {"format": "WEBP", "lossless": True, "method": 6, "exact": True}
    if icc_profile:
        options["icc_profile"] = icc_profile
    image.save(output, **options)
sys.stdout.buffer.write(output.getvalue())
`;

const safePythonProbeArguments = (program) => [
  '-I', '-c',
  "import site, sys; site.addsitedir(site.getusersitepackages()); exec(compile(sys.argv[1], '<ka-gallery-preview>', 'exec'))",
  program
];

const pythonExecutable = () => {
  const configured = String(process.env.KA_PYTHON_RUNTIME ?? '').trim();
  if (configured) {
    if (!isAbsolute(configured)) {
      fail('GALLERY_PREVIEW_UNAVAILABLE', '图库预览 Python 运行时路径无效', { status: 503 });
    }
    return configured;
  }
  return process.platform === 'win32' ? 'python.exe' : 'python3';
};

export const generatePreviewWithPillow = async (sourceBytes) => new Promise((resolve, reject) => {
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
    finish(new GalleryServiceError('GALLERY_PREVIEW_TIMEOUT', '图库预览生成超时', { status: 503 }));
  }, GENERATION_TIMEOUT_MS);
  child.stdout.on('data', (chunk) => {
    stdoutLength += chunk.length;
    if (stdoutLength > MAX_PREVIEW_BYTES) {
      child.kill();
      finish(new GalleryServiceError('GALLERY_PREVIEW_INVALID', '图库预览输出过大', { status: 422 }));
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
    'GALLERY_PREVIEW_UNAVAILABLE', '图库预览运行时不可用', { status: 503, cause: error }
  )));
  child.once('close', (code) => {
    if (code !== 0) {
      const detail = Buffer.concat(stderr).toString('utf8').trim().slice(0, 500);
      finish(new GalleryServiceError(
        'GALLERY_PREVIEW_FAILED',
        detail ? `图库预览生成失败：${detail}` : '图库预览生成失败',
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

const uint24le = (bytes, offset) => bytes[offset]
  | (bytes[offset + 1] << 8)
  | (bytes[offset + 2] << 16);

export const inspectLosslessWebP = (bytes) => {
  if (!Buffer.isBuffer(bytes) || bytes.length < 20 || bytes.length > MAX_PREVIEW_BYTES
    || bytes.toString('ascii', 0, 4) !== 'RIFF'
    || bytes.toString('ascii', 8, 12) !== 'WEBP'
    || bytes.readUInt32LE(4) !== bytes.length - 8) {
    fail('GALLERY_PREVIEW_INVALID', '图库预览不是完整的 WebP 文件', { status: 422 });
  }
  let offset = 12;
  let width = null;
  let height = null;
  let losslessChunks = 0;
  let iccProfile = null;
  let animated = false;
  let lossy = false;
  while (offset < bytes.length) {
    if (offset + 8 > bytes.length) {
      fail('GALLERY_PREVIEW_INVALID', '图库预览 WebP 块不完整', { status: 422 });
    }
    const type = bytes.toString('ascii', offset, offset + 4);
    const length = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + length;
    const next = end + (length % 2);
    if (end < start || next > bytes.length) {
      fail('GALLERY_PREVIEW_INVALID', '图库预览 WebP 块长度无效', { status: 422 });
    }
    if (type === 'VP8X') {
      if (length !== 10) fail('GALLERY_PREVIEW_INVALID', '图库预览 WebP 扩展头无效', { status: 422 });
      animated ||= Boolean(bytes[start] & 0x02);
      width = uint24le(bytes, start + 4) + 1;
      height = uint24le(bytes, start + 7) + 1;
    } else if (type === 'VP8L') {
      if (length < 5 || bytes[start] !== 0x2f) {
        fail('GALLERY_PREVIEW_INVALID', '图库预览 WebP 无损数据无效', { status: 422 });
      }
      const dimensions = bytes.readUInt32LE(start + 1);
      const chunkWidth = (dimensions & 0x3fff) + 1;
      const chunkHeight = ((dimensions >>> 14) & 0x3fff) + 1;
      if (width !== null && (width !== chunkWidth || height !== chunkHeight)) {
        fail('GALLERY_PREVIEW_INVALID', '图库预览 WebP 尺寸声明冲突', { status: 422 });
      }
      width = chunkWidth;
      height = chunkHeight;
      losslessChunks += 1;
    } else if (type === 'VP8 ') {
      lossy = true;
    } else if (type === 'ICCP') {
      iccProfile = bytes.subarray(start, end);
    } else if (type === 'ANIM' || type === 'ANMF') {
      animated = true;
    }
    offset = next;
  }
  if (offset !== bytes.length || losslessChunks !== 1 || lossy || animated
    || !Number.isSafeInteger(width) || !Number.isSafeInteger(height)
    || width < 1 || height < 1
    || width > GALLERY_PREVIEW_MAX_EDGE || height > GALLERY_PREVIEW_MAX_EDGE) {
    fail('GALLERY_PREVIEW_INVALID', '图库预览必须是最长边不超过 1600 像素的静态无损 WebP', { status: 422 });
  }
  return Object.freeze({
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    width,
    height,
    iccSha256: iccProfile ? createHash('sha256').update(iccProfile).digest('hex') : null
  });
};

const previewRelativePath = (sourceSha256) => (
  `.ka/state/gallery/previews/${GALLERY_PREVIEW_SPEC}/${sourceSha256.slice(0, 2)}/${sourceSha256}-w${GALLERY_PREVIEW_MAX_EDGE}.webp`
);
const metadataRelativePath = (previewPath) => `${previewPath}.json`;
const pause = () => new Promise((resolve) => setTimeout(resolve, LOCK_WAIT_MS));

const makeSemaphore = (limit) => {
  let active = 0;
  const queue = [];
  const release = () => {
    active -= 1;
    const next = queue.shift();
    if (!next) return;
    clearTimeout(next.timer);
    active += 1;
    next.resolve(release);
  };
  const acquire = async () => {
    if (active < limit) {
      active += 1;
      return release;
    }
    if (queue.length >= MAX_GENERATION_QUEUE) {
      fail('GALLERY_PREVIEW_BUSY', '图库预览生成队列已满', { status: 503 });
    }
    return new Promise((resolve, reject) => {
      const queued = { resolve, reject, timer: null };
      queued.timer = setTimeout(() => {
        const index = queue.indexOf(queued);
        if (index >= 0) queue.splice(index, 1);
        reject(new GalleryServiceError('GALLERY_PREVIEW_BUSY', '图库预览生成队列等待超时', { status: 503 }));
      }, GENERATION_QUEUE_TIMEOUT_MS);
      queue.push(queued);
    });
  };
  return async (operation) => {
    const releasePermit = await acquire();
    try { return await operation(); } finally { releasePermit(); }
  };
};

const withOrdinaryPermit = makeSemaphore(2);
const withHugePermit = makeSemaphore(1);
const withGenerationPermit = (source, operation) => (
  source.width * source.height >= HUGE_SOURCE_PIXELS
    ? withHugePermit(() => withOrdinaryPermit(operation))
    : withOrdinaryPermit(operation)
);
const singleFlights = new Map();

const readCached = async (projectRoot, relativePath, source) => {
  const target = join(projectRoot, ...relativePath.split('/'));
  try {
    await assertSafePath(projectRoot, target, { type: 'file' });
    const info = await lstat(target);
    if (info.size <= 0 || info.size > MAX_PREVIEW_BYTES) return { status: 'corrupt' };
    const bytes = await readFile(target);
    if (bytes.length !== info.size) return { status: 'corrupt' };
    const snapshot = inspectLosslessWebP(bytes);
    const metadata = await readSafeJson(
      projectRoot,
      join(projectRoot, ...metadataRelativePath(relativePath).split('/'))
    );
    const valid = metadata
      && typeof metadata === 'object' && !Array.isArray(metadata)
      && Object.keys(metadata).sort().join('\0') === [
        'height', 'iccSha256', 'previewSha256', 'processingSpec', 'size', 'sourceSha256', 'width'
      ].sort().join('\0')
      && metadata.processingSpec === GALLERY_PREVIEW_SPEC
      && metadata.sourceSha256 === source.sha256
      && metadata.previewSha256 === snapshot.sha256
      && metadata.size === snapshot.size
      && metadata.width === snapshot.width
      && metadata.height === snapshot.height
      && metadata.iccSha256 === snapshot.iccSha256;
    return valid
      ? { status: 'valid', verified: Object.freeze({ bytes, snapshot, mtimeMs: info.mtimeMs }) }
      : { status: 'corrupt' };
  } catch (error) {
    if (['ENOENT', 'GALLERY_PATH_MISSING', 'GALLERY_DATA_MISSING'].includes(error?.code)) {
      return { status: 'missing' };
    }
    if (['GALLERY_PREVIEW_INVALID', 'GALLERY_DATA_INVALID', 'GALLERY_DATA_UNSAFE',
      'GALLERY_DATA_CHANGED'].includes(error?.code)) return { status: 'corrupt' };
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
      return { acquired: true, lockPath };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
    const info = await lstat(lockPath);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      fail('GALLERY_PATH_UNSAFE', '图库预览生成锁不安全', { status: 409 });
    }
    if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
      await rmdir(lockPath).catch((error) => {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error?.code)) throw error;
      });
    } else await pause();
  }
  fail('GALLERY_PREVIEW_BUSY', '图库预览正在生成，请稍后重试', { status: 503 });
};

const syncFile = async (target) => {
  const handle = await open(target, 'r+');
  try { await handle.sync(); } finally { await handle.close(); }
};

const moveAsideIfPresent = async (projectRoot, target, backup) => {
  try {
    await assertSafePath(projectRoot, target, { type: 'file' });
    await rename(target, backup);
    await assertSafePath(projectRoot, backup, { type: 'file' });
    return true;
  } catch (error) {
    if (['ENOENT', 'GALLERY_PATH_MISSING'].includes(error?.code)) return false;
    throw error;
  }
};

const restoreBackup = async (projectRoot, target, backup, moved) => {
  if (!moved) return;
  await rm(target, { force: true });
  await assertSafePath(projectRoot, backup, { type: 'file' });
  await rename(backup, target);
};

const publishPreviewPair = async ({
  projectRoot, target, metadataTarget, temporary, metadataTemporary, publicationFault
}) => {
  const nonce = randomUUID();
  const targetBackup = join(dirname(target), `.${nonce}.previous.webp`);
  const metadataBackup = join(dirname(target), `.${nonce}.previous.json`);
  let targetMoved = false;
  let metadataMoved = false;
  let targetPublished = false;
  let metadataPublished = false;
  try {
    targetMoved = await moveAsideIfPresent(projectRoot, target, targetBackup);
    metadataMoved = await moveAsideIfPresent(projectRoot, metadataTarget, metadataBackup);
    await rename(temporary, target);
    targetPublished = true;
    await assertSafePath(projectRoot, target, { type: 'file' });
    await publicationFault('after_preview_publish');
    await rename(metadataTemporary, metadataTarget);
    metadataPublished = true;
    await assertSafePath(projectRoot, metadataTarget, { type: 'file' });
    await publicationFault('after_metadata_publish');
  } catch (error) {
    if (targetPublished) await rm(target, { force: true }).catch(() => {});
    if (metadataPublished) await rm(metadataTarget, { force: true }).catch(() => {});
    await restoreBackup(projectRoot, target, targetBackup, targetMoved).catch(() => {});
    await restoreBackup(projectRoot, metadataTarget, metadataBackup, metadataMoved).catch(() => {});
    throw error;
  } finally {
    await rm(targetBackup, { force: true }).catch(() => {});
    await rm(metadataBackup, { force: true }).catch(() => {});
  }
};

const readOrCreateInternal = async (projectRoot, source, {
  generate = generatePreviewWithPillow,
  publicationFault = async () => {}
} = {}) => {
  if (typeof generate !== 'function') throw new TypeError('preview generate must be a function');
  if (typeof publicationFault !== 'function') throw new TypeError('preview publicationFault must be a function');
  if (!source || !/^[a-f0-9]{64}$/u.test(source.sha256)
    || !Number.isSafeInteger(source.size) || source.size <= 0
    || !Number.isSafeInteger(source.width) || !Number.isSafeInteger(source.height)
    || source.width <= 0 || source.height <= 0) {
    fail('GALLERY_PREVIEW_INVALID_SOURCE', '图库预览源指纹无效', { status: 422 });
  }
  if (source.width * source.height > MAX_SOURCE_PIXELS) {
    fail('GALLERY_PREVIEW_SOURCE_TOO_LARGE', '图库图片像素超出预览安全上限', { status: 422 });
  }
  const relativePath = previewRelativePath(source.sha256);
  const target = join(projectRoot, ...relativePath.split('/'));
  const metadataTarget = join(projectRoot, ...metadataRelativePath(relativePath).split('/'));
  await ensureSafeDirectory(projectRoot, dirname(target));
  const cached = await readCached(projectRoot, relativePath, source);
  if (cached.status === 'valid') return cached.verified;
  const lock = await acquireLock(projectRoot, target, relativePath, source);
  if (!lock.acquired) return lock.cached.verified;
  const temporary = join(dirname(target), `.${randomUUID()}.tmp`);
  const metadataTemporary = `${temporary}.json`;
  try {
    const sourceBlob = await readGalleryBlob(projectRoot, source);
    let bytes;
    try {
      bytes = Buffer.from(await withGenerationPermit(source, () => generate(sourceBlob.bytes)));
    } catch (error) {
      if (error instanceof GalleryServiceError || error?.code === 'ENOSPC') throw error;
      fail('GALLERY_PREVIEW_FAILED', '图库预览生成失败', { status: 503, cause: error });
    }
    const snapshot = inspectLosslessWebP(bytes);
    await writeFile(temporary, bytes, { flag: 'wx' });
    await writeFile(metadataTemporary, `${JSON.stringify({
      processingSpec: GALLERY_PREVIEW_SPEC,
      sourceSha256: source.sha256,
      previewSha256: snapshot.sha256,
      size: snapshot.size,
      width: snapshot.width,
      height: snapshot.height,
      iccSha256: snapshot.iccSha256
    }, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    await assertSafePath(projectRoot, temporary, { type: 'file' });
    await assertSafePath(projectRoot, metadataTemporary, { type: 'file' });
    await syncFile(temporary);
    await syncFile(metadataTemporary);
    const raced = await readCached(projectRoot, relativePath, source);
    if (raced.status === 'valid') return raced.verified;
    await publishPreviewPair({
      projectRoot, target, metadataTarget, temporary, metadataTemporary, publicationFault
    });
    await syncGalleryDirectory(dirname(target));
    const installed = await readCached(projectRoot, relativePath, source);
    if (installed.status !== 'valid') {
      fail('GALLERY_PREVIEW_INVALID', '图库预览缓存写入后校验失败', { status: 409 });
    }
    return installed.verified;
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
    await rm(metadataTemporary, { force: true }).catch(() => {});
    await rmdir(lock.lockPath).catch(() => {});
  }
};

export const readOrCreateGalleryPreview = async (projectRoot, source, options) => {
  const normalizedRoot = process.platform === 'win32' ? String(projectRoot).toLowerCase() : String(projectRoot);
  const key = `${normalizedRoot}\0${GALLERY_PREVIEW_SPEC}\0${source?.sha256}`;
  const existing = singleFlights.get(key);
  if (existing) return existing;
  const running = readOrCreateInternal(projectRoot, source, options);
  singleFlights.set(key, running);
  try { return await running; } finally {
    if (singleFlights.get(key) === running) singleFlights.delete(key);
  }
};

export const previewCachePathForTest = previewRelativePath;
export const withPreviewGenerationPermitForTest = (source, operation) => withGenerationPermit(source, operation);
