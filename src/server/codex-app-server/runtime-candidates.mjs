import { createHash } from 'node:crypto';
import { execFile as nodeExecFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, posix, resolve as resolvePath, win32 } from 'node:path';
import { promisify } from 'node:util';

export const CODEX_DESKTOP_DISCOVERY_ENV = 'KA_CODEX_DESKTOP_DISCOVERY_B64';
export const MAX_RUNTIME_CANDIDATES = 16;
export const MAX_RUNTIME_MANIFEST_BYTES = 32 * 1024;

const execFile = promisify(nodeExecFile);
const MANIFEST_KEYS = Object.freeze(['allowedRoot', 'candidates', 'codexHome', 'version']);
const CANDIDATE_KEYS = Object.freeze(['path', 'running', 'sha256', 'source', 'version']);
const SOURCE_VALUES = Object.freeze(new Set([
  'running-desktop',
  'hash-directory',
  'top-level'
]));
const SHA256 = /^[0-9a-f]{64}$/u;
const HASH_DIRECTORY = /^[0-9a-f]{16}$/u;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const MAX_VERSION_OUTPUT_BYTES = 4096;
const VERSION_PROBE_HOME_PREFIX = 'ka-codex-version-probe-';

const SAFE_ENVIRONMENT_KEYS = Object.freeze([
  'ALLUSERSPROFILE', 'APPDATA', 'CODEX_CA_CERTIFICATE', 'COMSPEC',
  'HOMEDRIVE', 'HOMEPATH', 'HTTPS_PROXY', 'HTTP_PROXY', 'LOCALAPPDATA',
  'NO_PROXY', 'PATH', 'PATHEXT', 'PROGRAMDATA', 'PROGRAMFILES',
  'PROGRAMFILES(X86)', 'SSL_CERT_FILE', 'SYSTEMDRIVE', 'SYSTEMROOT',
  'TEMP', 'TMP', 'USERPROFILE', 'WINDIR'
]);

export class RuntimeCandidateError extends Error {
  constructor(code, message, cause = null) {
    super(message, cause ? { cause } : undefined);
    this.name = 'RuntimeCandidateError';
    this.code = code;
  }
}

const fail = (code, message, cause = null) => {
  throw new RuntimeCandidateError(code, message, cause);
};

const isRecord = (value) => value !== null && typeof value === 'object'
  && !Array.isArray(value);

const hasExactKeys = (value, expected) => (
  isRecord(value)
  && Object.keys(value).sort().join('\0') === [...expected].sort().join('\0')
);

const pathApiFor = (platform) => platform === 'win32' ? win32 : posix;

const normalizedPath = (value, { platform }) => {
  const pathApi = pathApiFor(platform);
  const withoutNamespace = platform === 'win32'
    ? String(value).replace(/^\\\\\?\\UNC\\/iu, '\\\\').replace(/^\\\\\?\\/u, '')
    : value;
  const normalized = pathApi.resolve(withoutNamespace);
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
};

const samePath = (left, right, options) => (
  normalizedPath(left, options) === normalizedPath(right, options)
);

const isWithin = (root, candidate, { platform }) => {
  const pathApi = pathApiFor(platform);
  const relative = pathApi.relative(root, candidate);
  return relative !== '..'
    && !relative.startsWith(`..${pathApi.sep}`)
    && !pathApi.isAbsolute(relative);
};

const strictBase64Decode = (encoded) => {
  if (typeof encoded !== 'string' || encoded.length === 0) {
    fail('RUNTIME_MANIFEST_MISSING', '缺少 Codex Desktop 运行时候选清单');
  }
  if (encoded.length > Math.ceil(MAX_RUNTIME_MANIFEST_BYTES / 3) * 4
    || encoded.length % 4 !== 0
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(encoded)) {
    fail('RUNTIME_MANIFEST_INVALID_BASE64', 'Codex Desktop 运行时候选清单不是规范 Base64');
  }
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.byteLength > MAX_RUNTIME_MANIFEST_BYTES
    || bytes.toString('base64') !== encoded) {
    fail('RUNTIME_MANIFEST_TOO_LARGE', 'Codex Desktop 运行时候选清单超过 32 KiB 上限');
  }
  return bytes;
};

export const deriveAllowedRuntimeRoot = ({
  environment = process.env,
  platform = process.platform
} = {}) => {
  const localAppData = Object.entries(environment).find(
    ([key, value]) => key.toUpperCase() === 'LOCALAPPDATA' && typeof value === 'string' && value
  )?.[1];
  if (!localAppData || !isAbsoluteForPlatform(localAppData, platform)) {
    fail('RUNTIME_ROOT_UNAVAILABLE', 'LOCALAPPDATA 不可用，无法推导 Codex Desktop 运行时根');
  }
  return pathApiFor(platform).resolve(localAppData, 'OpenAI', 'Codex', 'bin');
};

const isAbsoluteForPlatform = (value, platform) => (
  platform === process.platform ? isAbsolute(value) : pathApiFor(platform).isAbsolute(value)
);

const validateManifestCandidate = (candidate, index, { allowedRoot, platform }) => {
  if (!hasExactKeys(candidate, CANDIDATE_KEYS)) {
    fail('RUNTIME_CANDIDATE_SHAPE_INVALID', `候选 ${index + 1} 的字段不符合 v1 合同`);
  }
  if (typeof candidate.path !== 'string' || !isAbsoluteForPlatform(candidate.path, platform)
    || typeof candidate.version !== 'string' || !SEMVER.test(candidate.version)
    || typeof candidate.sha256 !== 'string' || !SHA256.test(candidate.sha256)
    || typeof candidate.running !== 'boolean' || !SOURCE_VALUES.has(candidate.source)) {
    fail('RUNTIME_CANDIDATE_VALUE_INVALID', `候选 ${index + 1} 的值无效`);
  }
  if ((candidate.source === 'running-desktop') !== candidate.running) {
    fail('RUNTIME_CANDIDATE_SOURCE_INVALID', `候选 ${index + 1} 的 running/source 不一致`);
  }

  const pathApi = pathApiFor(platform);
  const requested = pathApi.resolve(candidate.path);
  if (!isWithin(allowedRoot, requested, { platform }) || samePath(allowedRoot, requested, { platform })) {
    fail('RUNTIME_CANDIDATE_OUTSIDE_ROOT', `候选 ${index + 1} 越出 Codex Desktop 运行时根`);
  }
  const relative = pathApi.relative(allowedRoot, requested);
  const segments = relative.split(pathApi.sep);
  const topLevelShape = segments.length === 1 && segments[0].toLowerCase() === 'codex.exe';
  const hashShape = segments.length === 2
    && HASH_DIRECTORY.test(segments[0])
    && segments[1].toLowerCase() === 'codex.exe';
  if (candidate.source === 'top-level' && !topLevelShape) {
    fail('RUNTIME_CANDIDATE_PATH_SHAPE_INVALID', `候选 ${index + 1} 不是顶层 codex.exe`);
  }
  if (candidate.source === 'hash-directory' && !hashShape) {
    fail('RUNTIME_CANDIDATE_PATH_SHAPE_INVALID', `候选 ${index + 1} 不是哈希目录 codex.exe`);
  }
  if (candidate.source === 'running-desktop' && !topLevelShape && !hashShape) {
    fail('RUNTIME_CANDIDATE_PATH_SHAPE_INVALID', `候选 ${index + 1} 不是受支持的运行中 codex.exe`);
  }
  return Object.freeze({
    path: requested,
    source: candidate.source,
    running: candidate.running,
    version: candidate.version,
    sha256: candidate.sha256
  });
};

export const decodeRuntimeCandidateManifest = (encoded, {
  environment = process.env,
  platform = process.platform
} = {}) => {
  const bytes = strictBase64Decode(encoded);
  let text;
  let value;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    value = JSON.parse(text);
  } catch (error) {
    fail('RUNTIME_MANIFEST_INVALID_JSON', 'Codex Desktop 运行时候选清单不是有效 UTF-8 JSON', error);
  }
  if (!hasExactKeys(value, MANIFEST_KEYS) || value.version !== 1) {
    fail('RUNTIME_MANIFEST_SHAPE_INVALID', 'Codex Desktop 运行时候选清单不符合 v1 合同');
  }
  if (typeof value.allowedRoot !== 'string' || typeof value.codexHome !== 'string'
    || !Array.isArray(value.candidates) || value.candidates.length > MAX_RUNTIME_CANDIDATES
    || !isAbsoluteForPlatform(value.allowedRoot, platform)
    || !isAbsoluteForPlatform(value.codexHome, platform)) {
    fail('RUNTIME_MANIFEST_VALUE_INVALID', 'Codex Desktop 运行时候选清单包含无效值');
  }
  const derivedRoot = deriveAllowedRuntimeRoot({ environment, platform });
  if (!samePath(value.allowedRoot, derivedRoot, { platform })) {
    fail('RUNTIME_MANIFEST_ROOT_MISMATCH', '候选清单根与 LOCALAPPDATA 推导结果不一致');
  }
  const pathApi = pathApiFor(platform);
  const allowedRoot = pathApi.resolve(derivedRoot);
  const candidates = value.candidates.map((candidate, index) => (
    validateManifestCandidate(candidate, index, { allowedRoot, platform })
  ));
  return Object.freeze({
    version: 1,
    allowedRoot,
    codexHome: pathApi.resolve(value.codexHome),
    candidates: Object.freeze(candidates)
  });
};

export const createCodexChildEnvironment = (environment, codexHome) => {
  if (!isRecord(environment) || typeof codexHome !== 'string' || !codexHome) {
    throw new TypeError('Codex child environment requires an environment and codexHome');
  }
  const result = {};
  for (const safeName of SAFE_ENVIRONMENT_KEYS) {
    const matched = Object.keys(environment).find((key) => key.toUpperCase() === safeName);
    if (matched && typeof environment[matched] === 'string') result[matched] = environment[matched];
  }
  result.CODEX_HOME = codexHome;
  return Object.freeze(result);
};

export const sha256File = (target, { createReadStreamImpl = createReadStream } = {}) => (
  new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256');
    let settled = false;
    const stream = createReadStreamImpl(target);
    const reject = (error) => {
      if (settled) return;
      settled = true;
      rejectHash(error);
    };
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      resolveHash(hash.digest('hex'));
    });
  })
);

export const probeCodexExecutableVersion = async (candidate, {
  environment = process.env,
  realCodexHome = null,
  platform = process.platform,
  signal = undefined,
  createProbeHomeImpl = () => mkdtemp(join(tmpdir(), VERSION_PROBE_HOME_PREFIX)),
  removeProbeHomeImpl = (probeHome) => rm(probeHome, {
    recursive: true,
    force: true,
    maxRetries: 2
  }),
  execFileImpl = execFile,
  timeoutMs = 5000
} = {}) => {
  let probeHome = null;
  let detectedVersion = null;
  try {
    signal?.throwIfAborted();
    if (realCodexHome !== null
      && (typeof realCodexHome !== 'string'
        || !isAbsoluteForPlatform(realCodexHome, platform))) {
      fail('RUNTIME_VERSION_PROBE_HOME_INVALID', '正式 CODEX_HOME 无效');
    }
    const createdProbeHome = await createProbeHomeImpl();
    if (typeof createdProbeHome !== 'string'
      || !isAbsoluteForPlatform(createdProbeHome, platform)) {
      fail('RUNTIME_VERSION_PROBE_HOME_INVALID', '版本探测临时 CODEX_HOME 无效');
    }
    const resolvedProbeHome = pathApiFor(platform).resolve(createdProbeHome);
    if (realCodexHome !== null) {
      if (samePath(resolvedProbeHome, realCodexHome, { platform })) {
        fail('RUNTIME_VERSION_PROBE_HOME_COLLISION', '版本探测不得使用正式 CODEX_HOME');
      }
    }
    probeHome = resolvedProbeHome;
    signal?.throwIfAborted();
    const { stdout = '', stderr = '' } = await execFileImpl(candidate.path, ['--version'], {
      env: createCodexChildEnvironment(environment, probeHome),
      shell: false,
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: MAX_VERSION_OUTPUT_BYTES,
      encoding: 'utf8',
      signal
    });
    const matches = `${String(stdout)}\n${String(stderr)}`
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .flatMap((line) => {
        const match = line.match(/^codex-cli (\S+)$/u);
        return match && SEMVER.test(match[1]) ? [match[1]] : [];
      });
    if (matches.length !== 1) {
      fail('RUNTIME_CANDIDATE_VERSION_UNREADABLE', 'codex.exe 未返回可验证的语义版本');
    }
    detectedVersion = matches[0];
  } finally {
    if (probeHome !== null) {
      try {
        await removeProbeHomeImpl(probeHome);
      } catch (error) {
        fail('RUNTIME_VERSION_PROBE_HOME_CLEANUP_FAILED', '无法清理版本探测临时 CODEX_HOME', error);
      }
    }
  }
  signal?.throwIfAborted();
  return detectedVersion;
};

const parseSemver = (value) => {
  const match = value.match(SEMVER);
  return {
    core: match.slice(1, 4).map(Number),
    prerelease: match[4]?.split('.') ?? null
  };
};

const comparePrerelease = (left, right) => {
  if (left === null && right === null) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    if (left[index] === undefined) return -1;
    if (right[index] === undefined) return 1;
    if (left[index] === right[index]) continue;
    const leftNumber = /^\d+$/u.test(left[index]) ? Number(left[index]) : null;
    const rightNumber = /^\d+$/u.test(right[index]) ? Number(right[index]) : null;
    if (leftNumber !== null && rightNumber !== null) return Math.sign(leftNumber - rightNumber);
    if (leftNumber !== null) return -1;
    if (rightNumber !== null) return 1;
    return left[index].localeCompare(right[index], 'en');
  }
  return 0;
};

export const compareSemver = (left, right) => {
  const parsedLeft = parseSemver(left);
  const parsedRight = parseSemver(right);
  for (let index = 0; index < 3; index += 1) {
    if (parsedLeft.core[index] !== parsedRight.core[index]) {
      return Math.sign(parsedLeft.core[index] - parsedRight.core[index]);
    }
  }
  return comparePrerelease(parsedLeft.prerelease, parsedRight.prerelease);
};

const isRunningCandidate = (candidate) => (
  candidate.running === true || candidate.source === 'running-desktop'
);

const candidateSourcePriority = (candidate) => (
  candidate.source === 'hash-directory' ? 0 : candidate.source === 'top-level' ? 1 : 2
);

export const sortRuntimeCandidates = (candidates, { platform = process.platform } = {}) => {
  const sorted = [...candidates].sort((left, right) => {
    const running = Number(isRunningCandidate(right)) - Number(isRunningCandidate(left));
    if (running !== 0) return running;
    const version = compareSemver(right.version, left.version);
    if (version !== 0) return version;
    const source = candidateSourcePriority(left) - candidateSourcePriority(right);
    if (source !== 0) return source;
    return normalizedPath(left.path, { platform }).localeCompare(
      normalizedPath(right.path, { platform }),
      'en'
    );
  });
  const seen = new Set();
  return Object.freeze(sorted.filter((candidate) => {
    const key = normalizedPath(candidate.path, { platform });
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }));
};

export const verifyRuntimeCandidateManifest = async (manifest, {
  platform = process.platform,
  environment = process.env,
  lstatImpl = lstat,
  realpathImpl = realpath,
  sha256FileImpl = sha256File,
  probeVersionImpl = probeCodexExecutableVersion,
  signal = undefined,
  minExecutableBytes = 1,
  maxExecutableBytes = 512 * 1024 * 1024
} = {}) => {
  signal?.throwIfAborted();
  if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.candidates)) {
    throw new TypeError('A decoded runtime candidate manifest is required');
  }
  if (manifest.candidates.length === 0) {
    const expectedRoot = deriveAllowedRuntimeRoot({ environment, platform });
    if (typeof manifest.allowedRoot !== 'string' || typeof manifest.codexHome !== 'string'
      || !isAbsoluteForPlatform(manifest.codexHome, platform)
      || !samePath(manifest.allowedRoot, expectedRoot, { platform })) {
      fail('RUNTIME_MANIFEST_VALUE_INVALID', '空候选清单包含无效路径');
    }
    return Object.freeze({
      version: 1,
      allowedRoot: pathApiFor(platform).resolve(expectedRoot),
      codexHome: pathApiFor(platform).resolve(manifest.codexHome),
      candidates: Object.freeze([]),
      rejected: Object.freeze([])
    });
  }
  let rootInfo;
  let homeInfo;
  try {
    rootInfo = await lstatImpl(manifest.allowedRoot);
    homeInfo = await lstatImpl(manifest.codexHome);
  } catch (error) {
    fail('RUNTIME_MANIFEST_PATH_UNAVAILABLE', '候选根或 CODEX_HOME 不可用', error);
  }
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()
    || !homeInfo.isDirectory() || homeInfo.isSymbolicLink()) {
    fail('RUNTIME_MANIFEST_PATH_UNSAFE', '候选根和 CODEX_HOME 必须是非重解析的普通目录');
  }
  const canonicalRoot = pathApiFor(platform).resolve(
    platform === 'win32'
      ? String(await realpathImpl(manifest.allowedRoot)).replace(/^\\\\\?\\UNC\\/iu, '\\\\').replace(/^\\\\\?\\/u, '')
      : await realpathImpl(manifest.allowedRoot)
  );
  const canonicalHome = pathApiFor(platform).resolve(
    platform === 'win32'
      ? String(await realpathImpl(manifest.codexHome)).replace(/^\\\\\?\\UNC\\/iu, '\\\\').replace(/^\\\\\?\\/u, '')
      : await realpathImpl(manifest.codexHome)
  );
  if (!samePath(canonicalRoot, manifest.allowedRoot, { platform })) {
    fail('RUNTIME_MANIFEST_ROOT_REPARSED', 'Codex Desktop 运行时根解析到其他位置');
  }
  if (!samePath(canonicalHome, manifest.codexHome, { platform })) {
    fail('RUNTIME_MANIFEST_HOME_REPARSED', 'CODEX_HOME 解析到清单声明之外的位置');
  }

  const verified = [];
  const rejected = [];
  for (const candidate of manifest.candidates) {
    try {
      signal?.throwIfAborted();
      const pathApi = pathApiFor(platform);
      const relative = pathApi.relative(manifest.allowedRoot, candidate.path);
      const parent = pathApi.dirname(candidate.path);
      if (relative.includes(pathApi.sep)) {
        const parentInfo = await lstatImpl(parent);
        if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink()) {
          fail('RUNTIME_CANDIDATE_REPARSED', '候选哈希目录是重解析点或不是普通目录');
        }
      }
      const info = await lstatImpl(candidate.path);
      if (!info.isFile() || info.isSymbolicLink()
        || info.size < minExecutableBytes || info.size > maxExecutableBytes) {
        fail('RUNTIME_CANDIDATE_FILE_INVALID', '候选 codex.exe 不是受支持的普通文件');
      }
      const resolvedCandidatePath = await realpathImpl(candidate.path);
      const canonicalPath = pathApiFor(platform).resolve(
        platform === 'win32'
          ? String(resolvedCandidatePath).replace(/^\\\\\?\\UNC\\/iu, '\\\\').replace(/^\\\\\?\\/u, '')
          : resolvedCandidatePath
      );
      if (!samePath(canonicalPath, candidate.path, { platform })
        || !isWithin(canonicalRoot, canonicalPath, { platform })) {
        fail('RUNTIME_CANDIDATE_REPARSED', '候选 codex.exe 解析到允许根之外');
      }
      const actualSha256 = await sha256FileImpl(canonicalPath);
      if (actualSha256 !== candidate.sha256) {
        fail('RUNTIME_CANDIDATE_SHA_MISMATCH', '候选 codex.exe 的 SHA-256 与清单不一致');
      }
      const actualVersion = await probeVersionImpl(candidate, {
        environment,
        realCodexHome: canonicalHome,
        platform,
        signal
      });
      signal?.throwIfAborted();
      if (actualVersion !== candidate.version) {
        fail('RUNTIME_CANDIDATE_VERSION_MISMATCH', '候选 codex.exe 的版本与清单不一致');
      }
      verified.push(Object.freeze({ ...candidate, path: canonicalPath }));
    } catch (error) {
      rejected.push(Object.freeze({
        source: candidate.source,
        version: candidate.version,
        code: error instanceof RuntimeCandidateError
          ? error.code
          : 'RUNTIME_CANDIDATE_VERIFICATION_FAILED'
      }));
    }
  }
  return Object.freeze({
    version: 1,
    allowedRoot: canonicalRoot,
    codexHome: canonicalHome,
    candidates: sortRuntimeCandidates(verified, { platform }),
    rejected: Object.freeze(rejected)
  });
};
