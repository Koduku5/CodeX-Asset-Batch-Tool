import { spawn as nodeSpawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, open, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, win32 } from 'node:path';

import {
  MAX_REFERENCE_IMAGE_BYTES as MAX_VALIDATED_IMAGE_INPUT_BYTES,
  MAX_REFERENCE_IMAGE_PIXELS as MAX_VALIDATED_IMAGE_INPUT_PIXELS,
  readValidatedReferenceImageInfo
} from '../../engine/scripts/lib/pipeline_runtime.mjs';
import {
  canonicalSoftwareScriptsRoot,
  resolveSoftwareScriptFile
} from './software-runtime-layout.mjs';

export const MAX_IMAGE_INPUT_BYTES = MAX_VALIDATED_IMAGE_INPUT_BYTES;
export const MAX_IMAGE_INPUT_PIXELS = MAX_VALIDATED_IMAGE_INPUT_PIXELS;
export const IMAGE_INPUT_NORMALIZER_TIMEOUT_MS = 60_000;

const TERMINATION_GRACE_MS = 5_000;
const EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.bmp', '.webp']);
const SAFE_ENV_KEYS = new Set([
  'ALLUSERSPROFILE', 'APPDATA', 'COMSPEC', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA',
  'OS', 'PATH', 'PATHEXT', 'PROGRAMDATA', 'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP', 'TMP',
  'USERPROFILE', 'WINDIR'
]);

export class ImageInputNormalizerError extends Error {
  constructor(reason, message, { cause = null, detail = '' } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ImageInputNormalizerError';
    this.reason = reason;
    this.detail = detail;
  }
}

const normalizationError = (reason, message, options) => (
  new ImageInputNormalizerError(reason, message, options)
);

const environmentValue = (environment, name) => {
  const key = Object.keys(environment).find((candidate) => candidate.toUpperCase() === name);
  return key && typeof environment[key] === 'string' ? environment[key].trim() : '';
};

export const safeImageToolEnvironment = (environment = process.env) => Object.fromEntries(
  Object.entries(environment).filter(([key, value]) => (
    SAFE_ENV_KEYS.has(key.toUpperCase()) && typeof value === 'string'
  ))
);

export const resolveTrustedPowerShellExecutable = async ({
  platform = process.platform,
  environment = process.env,
  lstatImpl = lstat,
  realpathImpl = realpath
} = {}) => {
  if (platform !== 'win32') throw new Error('trusted Windows PowerShell is unavailable');
  const systemRoot = environmentValue(environment, 'SYSTEMROOT')
    || environmentValue(environment, 'WINDIR');
  if (!win32.isAbsolute(systemRoot)) throw new Error('trusted Windows root is unavailable');
  const expected = win32.join(
    win32.normalize(systemRoot), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'
  );
  const info = await lstatImpl(expected);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error('trusted Windows PowerShell is not a plain file');
  }
  const canonical = await realpathImpl(expected);
  if (win32.normalize(canonical).toLowerCase() !== win32.normalize(expected).toLowerCase()) {
    throw new Error('trusted Windows PowerShell path changed during resolution');
  }
  return canonical;
};

export const runImageInputTool = async ({
  source,
  destination,
  scriptsRoot,
  maxBytes = MAX_IMAGE_INPUT_BYTES,
  maxPixels = MAX_IMAGE_INPUT_PIXELS,
  spawnImpl = nodeSpawn,
  environment = process.env,
  resolvePowerShellExecutable = resolveTrustedPowerShellExecutable,
  timeoutMs = IMAGE_INPUT_NORMALIZER_TIMEOUT_MS,
  terminationGraceMs = TERMINATION_GRACE_MS
}) => {
  let executable;
  let powershellRunner;
  let normalizer;
  try {
    [executable, powershellRunner, normalizer] = await Promise.all([
      resolvePowerShellExecutable({ environment }),
      resolveSoftwareScriptFile(scriptsRoot, ['commands', 'python.ps1']),
      resolveSoftwareScriptFile(scriptsRoot, ['pipeline', 'normalize_reference_image.py'])
    ]);
  } catch (cause) {
    throw normalizationError('tool-start', 'image input tool is unavailable', { cause });
  }

  return new Promise((resolvePromise, rejectPromise) => {
    let child;
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let timeout = null;
    let terminationTimer = null;
    const finish = (error = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (terminationTimer !== null) clearTimeout(terminationTimer);
      if (error) rejectPromise(error);
      else resolvePromise();
    };
    try {
      child = spawnImpl(executable, [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', powershellRunner,
        normalizer, source, destination, String(maxBytes), String(maxPixels)
      ], {
        cwd: scriptsRoot,
        env: safeImageToolEnvironment(environment),
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe']
      });
    } catch (cause) {
      finish(normalizationError('tool-start', 'image input tool could not start', { cause }));
      return;
    }
    child.stderr?.setEncoding?.('utf8');
    child.stderr?.on('data', (chunk) => { stderr = `${stderr}${String(chunk)}`.slice(-2048); });
    child.once('error', (cause) => {
      if (!timedOut) {
        finish(normalizationError('tool-start', 'image input tool failed to start', { cause }));
      }
    });
    child.once('close', (code) => {
      if (timedOut) finish(normalizationError('timeout', 'image input tool timed out'));
      else if (code === 0) finish();
      else finish(normalizationError('invalid-image', 'image input could not be normalized', {
        detail: stderr.trim()
      }));
    });
    timeout = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch (cause) {
        finish(normalizationError('termination', 'image input tool could not be terminated', { cause }));
        return;
      }
      terminationTimer = setTimeout(() => {
        finish(normalizationError('termination', 'image input tool did not terminate'));
      }, terminationGraceMs);
    }, timeoutMs);
  });
};

const writeUpload = async (stream, target) => {
  if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
    throw normalizationError('invalid-body', 'image input stream is unreadable');
  }
  const handle = await open(target, 'wx', 0o600);
  let size = 0;
  try {
    for await (const raw of stream) {
      const chunk = Buffer.isBuffer(raw)
        ? raw
        : ArrayBuffer.isView(raw)
          ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
          : Buffer.from(raw);
      size += chunk.byteLength;
      if (size > MAX_IMAGE_INPUT_BYTES) {
        throw normalizationError('too-large', 'image input exceeds the size limit');
      }
      await handle.write(chunk);
    }
    await handle.sync();
  } finally {
    await handle.close().catch(() => {});
  }
  if (size === 0) throw normalizationError('empty', 'image input is empty');
};

export const createImageInputNormalizer = ({
  materializeProjectRuntime,
  runTool = runImageInputTool,
  temporaryRoot = tmpdir(),
  toolOptions = {}
} = {}) => {
  if (typeof materializeProjectRuntime !== 'function' || typeof runTool !== 'function') {
    throw new TypeError('image input normalizer dependencies are invalid');
  }

  const normalize = async ({ projectId, projectRoot, sourceName, stream }) => {
    const extension = extname(typeof sourceName === 'string' ? sourceName : '').toLowerCase();
    if (!EXTENSIONS.has(extension)) {
      throw normalizationError('invalid-name', 'image input filename or extension is invalid');
    }
    const workspace = await mkdtemp(join(temporaryRoot, 'ka-image-input-'));
    const source = join(workspace, `source${extension}`);
    const destination = join(workspace, 'normalized.png');
    try {
      await writeUpload(stream, source);
      let scriptsRoot;
      try {
        const runtime = await materializeProjectRuntime({ projectId, projectRoot });
        scriptsRoot = await canonicalSoftwareScriptsRoot(runtime?.scriptsRoot, { projectRoot });
      } catch (cause) {
        throw normalizationError('runtime-unavailable', 'image input runtime is unavailable', { cause });
      }
      await runTool({
        source,
        destination,
        scriptsRoot,
        maxBytes: MAX_IMAGE_INPUT_BYTES,
        maxPixels: MAX_IMAGE_INPUT_PIXELS,
        ...toolOptions
      });
      const snapshot = await readValidatedReferenceImageInfo(destination);
      if (!snapshot) {
        throw normalizationError('invalid-image', 'normalized image input is invalid');
      }
      const bytes = await readFile(destination);
      const digest = createHash('sha256').update(bytes).digest('hex');
      if (bytes.length !== snapshot.size || digest !== snapshot.sha256) {
        throw normalizationError('changed', 'normalized image input changed during validation');
      }
      return Object.freeze({
        sourceName,
        bytes,
        size: snapshot.size,
        sha256: snapshot.sha256,
        width: snapshot.width,
        height: snapshot.height
      });
    } finally {
      await rm(workspace, { recursive: true, force: true }).catch(() => {});
    }
  };

  return Object.freeze({ normalize });
};
