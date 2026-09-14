import { spawn as nodeSpawn } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { win32 } from 'node:path';

import { resolveSoftwareScriptFile } from './software-runtime-layout.mjs';

export const GALLERY_IMAGE_NORMALIZER_TIMEOUT_MS = 60_000;
const TERMINATION_GRACE_MS = 5_000;
const SAFE_ENV_KEYS = new Set([
  'ALLUSERSPROFILE', 'APPDATA', 'COMSPEC', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA',
  'OS', 'PATH', 'PATHEXT', 'PROGRAMDATA', 'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP', 'TMP',
  'USERPROFILE', 'WINDIR'
]);

const environmentValue = (environment, name) => {
  const key = Object.keys(environment).find((candidate) => candidate.toUpperCase() === name);
  return key && typeof environment[key] === 'string' ? environment[key].trim() : '';
};

export const safeGalleryToolEnvironment = (environment = process.env) => Object.fromEntries(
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
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('trusted Windows PowerShell is not a plain file');
  const canonical = await realpathImpl(expected);
  if (win32.normalize(canonical).toLowerCase() !== win32.normalize(expected).toLowerCase()) {
    throw new Error('trusted Windows PowerShell path changed during resolution');
  }
  return canonical;
};

export const runGalleryImageNormalizer = async ({
  source,
  destination,
  scriptsRoot,
  maxBytes,
  maxPixels,
  spawnImpl = nodeSpawn,
  environment = process.env,
  resolvePowerShellExecutable = resolveTrustedPowerShellExecutable,
  timeoutMs = GALLERY_IMAGE_NORMALIZER_TIMEOUT_MS,
  terminationGraceMs = TERMINATION_GRACE_MS,
  createError
}) => {
  if (typeof createError !== 'function') throw new TypeError('normalizer createError must be a function');
  let executable;
  let powershellRunner;
  let normalizer;
  try {
    [executable, powershellRunner, normalizer] = await Promise.all([
      resolvePowerShellExecutable({ environment }),
      resolveSoftwareScriptFile(scriptsRoot, ['commands', 'python.ps1']),
      resolveSoftwareScriptFile(scriptsRoot, ['pipeline', 'normalize_reference_image.py'])
    ]);
  } catch (error) {
    throw createError('start', '', error);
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
        env: safeGalleryToolEnvironment(environment),
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe']
      });
    } catch (error) {
      finish(createError('start', '', error));
      return;
    }
    child.stderr?.setEncoding?.('utf8');
    child.stderr?.on('data', (chunk) => { stderr = `${stderr}${String(chunk)}`.slice(-2048); });
    child.once('error', (error) => {
      if (!timedOut) finish(createError('start', '', error));
    });
    child.once('close', (code) => {
      if (timedOut) finish(createError('timeout'));
      else if (code === 0) finish();
      else finish(createError('invalid', stderr.trim()));
    });
    timeout = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch (error) {
        finish(createError('termination', '', error));
        return;
      }
      terminationTimer = setTimeout(() => {
        finish(createError('termination'));
      }, terminationGraceMs);
    }, timeoutMs);
  });
};
