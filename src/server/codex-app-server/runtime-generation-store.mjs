import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';

const STORE_VERSION = 1;
const MAX_STORE_BYTES = 4096;
const GENERATION = /^[0-9a-f]{32}$/u;
const FINGERPRINT = /^[0-9a-f]{64}$/u;
const STORE_KEYS = Object.freeze(['identityFingerprint', 'runtimeGeneration', 'version']);

export class RuntimeGenerationStoreError extends Error {
  constructor(code, message, cause = null) {
    super(message, cause ? { cause } : undefined);
    this.name = 'RuntimeGenerationStoreError';
    this.code = code;
  }
}

const isRecord = (value) => value !== null && typeof value === 'object'
  && !Array.isArray(value);

const stableValue = (value, seen = new Set()) => {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map((entry) => stableValue(entry, seen));
  if (!isRecord(value)) return String(value ?? '');
  if (seen.has(value)) throw new TypeError('Runtime identity cannot contain cycles');
  seen.add(value);
  const result = {};
  for (const key of Object.keys(value).sort()) result[key] = stableValue(value[key], seen);
  seen.delete(value);
  return result;
};

const fingerprint = (value) => createHash('sha256')
  .update(JSON.stringify(stableValue(value)), 'utf8')
  .digest('hex');

const normalizedHomeIdentity = (codexHome, platform) => {
  const home = resolve(codexHome);
  return platform === 'win32' ? home.toLowerCase() : home;
};

export const createRuntimeIdentityFingerprint = ({
  cliSha256,
  codexHome,
  account,
  capabilities,
  platform = process.platform
}) => {
  if (typeof cliSha256 !== 'string' || !FINGERPRINT.test(cliSha256)
    || typeof codexHome !== 'string' || codexHome.length === 0
    || (account !== null && !isRecord(account)) || !isRecord(capabilities)) {
    throw new TypeError('CLI SHA, CODEX_HOME, account and capabilities are required');
  }
  return fingerprint({
    cliSha256,
    codexHomeFingerprint: fingerprint(normalizedHomeIdentity(codexHome, platform)),
    accountFingerprint: fingerprint(account),
    capabilityFingerprint: fingerprint(capabilities)
  });
};

const validStoredState = (value) => (
  isRecord(value)
  && Object.keys(value).sort().join('\0') === [...STORE_KEYS].sort().join('\0')
  && value.version === STORE_VERSION
  && typeof value.runtimeGeneration === 'string'
  && GENERATION.test(value.runtimeGeneration)
  && typeof value.identityFingerprint === 'string'
  && FINGERPRINT.test(value.identityFingerprint)
);

const parseStoredState = (text) => {
  if (Buffer.byteLength(text, 'utf8') > MAX_STORE_BYTES) return null;
  try {
    const value = JSON.parse(text);
    return validStoredState(value) ? value : null;
  } catch {
    return null;
  }
};

export const createRuntimeGenerationStore = ({
  softwareRoot,
  readFileImpl = readFile,
  mkdirImpl = mkdir,
  writeJsonFileAtomicImpl = writeJsonFileAtomic,
  randomBytesImpl = randomBytes,
  platform = process.platform
} = {}) => {
  if (typeof softwareRoot !== 'string' || softwareRoot.length === 0
    || typeof readFileImpl !== 'function' || typeof mkdirImpl !== 'function'
    || typeof writeJsonFileAtomicImpl !== 'function' || typeof randomBytesImpl !== 'function') {
    throw new TypeError('Runtime generation store dependencies are invalid');
  }
  const target = join(resolve(softwareRoot), 'settings', 'codex-app-server-runtime.json');
  let cached = undefined;
  let operation = Promise.resolve();

  const load = async () => {
    if (cached !== undefined) return cached;
    try {
      cached = parseStoredState(await readFileImpl(target, 'utf8'));
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        throw new RuntimeGenerationStoreError(
          'RUNTIME_GENERATION_READ_FAILED',
          '无法读取 Codex App Server 运行时身份',
          error
        );
      }
      cached = null;
    }
    return cached;
  };

  const resolveGeneration = (identity) => {
    const run = async () => {
      const identityFingerprint = createRuntimeIdentityFingerprint({ ...identity, platform });
      const previous = await load();
      if (previous?.identityFingerprint === identityFingerprint) {
        return previous.runtimeGeneration;
      }
      const bytes = randomBytesImpl(16);
      const runtimeGeneration = Buffer.from(bytes).toString('hex');
      if (!GENERATION.test(runtimeGeneration)) {
        throw new RuntimeGenerationStoreError(
          'RUNTIME_GENERATION_RANDOM_INVALID',
          '无法生成安全的 Codex App Server 运行时身份'
        );
      }
      const next = Object.freeze({
        version: STORE_VERSION,
        runtimeGeneration,
        identityFingerprint
      });
      try {
        await mkdirImpl(dirname(target), { recursive: true });
        await writeJsonFileAtomicImpl(target, next);
      } catch (error) {
        throw new RuntimeGenerationStoreError(
          'RUNTIME_GENERATION_WRITE_FAILED',
          '无法保存 Codex App Server 运行时身份',
          error
        );
      }
      cached = next;
      return runtimeGeneration;
    };
    const result = operation.then(run, run);
    operation = result.then(() => undefined, () => undefined);
    return result;
  };

  const inspect = async () => {
    const state = await load();
    return state === null ? null : Object.freeze({ ...state });
  };

  return Object.freeze({
    resolve: resolveGeneration,
    inspect,
    get target() { return target; }
  });
};
