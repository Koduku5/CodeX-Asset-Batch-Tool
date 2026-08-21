import { statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const moduleRequire = createRequire(import.meta.url);

const TARGET_BY_PLATFORM = Object.freeze({
  'linux:x64': Object.freeze({ targetTriple: 'x86_64-unknown-linux-musl', packageName: '@openai/codex-linux-x64' }),
  'linux:arm64': Object.freeze({ targetTriple: 'aarch64-unknown-linux-musl', packageName: '@openai/codex-linux-arm64' }),
  'android:x64': Object.freeze({ targetTriple: 'x86_64-unknown-linux-musl', packageName: '@openai/codex-linux-x64' }),
  'android:arm64': Object.freeze({ targetTriple: 'aarch64-unknown-linux-musl', packageName: '@openai/codex-linux-arm64' }),
  'darwin:x64': Object.freeze({ targetTriple: 'x86_64-apple-darwin', packageName: '@openai/codex-darwin-x64' }),
  'darwin:arm64': Object.freeze({ targetTriple: 'aarch64-apple-darwin', packageName: '@openai/codex-darwin-arm64' }),
  'win32:x64': Object.freeze({ targetTriple: 'x86_64-pc-windows-msvc', packageName: '@openai/codex-win32-x64' }),
  'win32:arm64': Object.freeze({ targetTriple: 'aarch64-pc-windows-msvc', packageName: '@openai/codex-win32-arm64' })
});

export class CodexLocalRuntimeError extends Error {
  constructor(code, message, cause = null) {
    super(message);
    this.name = 'CodexLocalRuntimeError';
    this.code = code;
    this.cause = cause;
  }
}

const ordinaryFile = (path) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

const ordinaryDirectory = (path) => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

export const resolveCodexTarget = (platform = process.platform, arch = process.arch) => {
  const target = TARGET_BY_PLATFORM[`${platform}:${arch}`];
  if (!target) {
    throw new CodexLocalRuntimeError(
      'CODEX_PLATFORM_UNSUPPORTED',
      `Codex 不支持当前平台：${platform} (${arch})`
    );
  }
  return target;
};

export const resolveBundledCodexRuntime = ({
  platform = process.platform,
  arch = process.arch,
  resolveCodexPackageJson = () => moduleRequire.resolve('@openai/codex/package.json'),
  resolvePlatformPackageJson = null,
  readCodexPackage = (packageJson) => moduleRequire(packageJson),
  isFile = ordinaryFile,
  isDirectory = ordinaryDirectory
} = {}) => {
  const target = resolveCodexTarget(platform, arch);
  let codexPackageJson;
  let platformPackageJson;
  let codexPackage;
  try {
    codexPackageJson = resolveCodexPackageJson();
    codexPackage = readCodexPackage(codexPackageJson);
    const packageResolver = resolvePlatformPackageJson
      ?? ((packageName, packageJson) => createRequire(packageJson).resolve(`${packageName}/package.json`));
    platformPackageJson = packageResolver(target.packageName, codexPackageJson);
  } catch (error) {
    throw new CodexLocalRuntimeError(
      'CODEX_BUNDLED_RUNTIME_UNAVAILABLE',
      '找不到项目内置 Codex CLI；请恢复锁定的 @openai/codex-sdk 生产依赖',
      error
    );
  }
  if (typeof codexPackage?.version !== 'string' || !codexPackage.version.trim()) {
    throw new CodexLocalRuntimeError(
      'CODEX_BUNDLED_RUNTIME_INCOMPLETE',
      '项目内置 Codex CLI 缺少版本信息'
    );
  }

  const cliEntry = join(dirname(codexPackageJson), 'bin', 'codex.js');
  const packageRoot = join(dirname(platformPackageJson), 'vendor', target.targetTriple);
  const binaryName = platform === 'win32' ? 'codex.exe' : 'codex';
  const modernExecutable = join(packageRoot, 'bin', binaryName);
  const modernManifest = join(packageRoot, 'codex-package.json');
  const legacyExecutable = join(packageRoot, 'codex', binaryName);
  let executablePath;
  let toolDirectory;
  if (isFile(modernExecutable) && isFile(modernManifest)) {
    executablePath = modernExecutable;
    toolDirectory = join(packageRoot, 'codex-path');
  } else if (isFile(legacyExecutable)) {
    executablePath = legacyExecutable;
    toolDirectory = join(packageRoot, 'path');
  }
  if (!isFile(cliEntry) || !executablePath) {
    throw new CodexLocalRuntimeError(
      'CODEX_BUNDLED_RUNTIME_INCOMPLETE',
      `项目内置 Codex CLI 不完整：${target.targetTriple}`
    );
  }

  const pathDirectories = [dirname(executablePath)];
  if (isDirectory(toolDirectory)) pathDirectories.push(toolDirectory);
  return Object.freeze({
    source: 'bundled-npm',
    platform,
    arch,
    targetTriple: target.targetTriple,
    packageName: target.packageName,
    version: codexPackage.version.trim(),
    cliEntry,
    executablePath,
    pathDirectories: Object.freeze(pathDirectories)
  });
};

const samePathEntry = (left, right, platform) => platform === 'win32'
  ? left.toLowerCase() === right.toLowerCase()
  : left === right;

export const environmentWithBundledCodex = (
  environment,
  runtime,
  { platform = runtime?.platform ?? process.platform } = {}
) => {
  if (!environment || typeof environment !== 'object' || !runtime || !Array.isArray(runtime.pathDirectories)) {
    throw new TypeError('Codex runtime environment requires an environment object and path directories');
  }
  const result = Object.fromEntries(
    Object.entries(environment).filter(([, value]) => typeof value === 'string')
  );
  const pathKeys = Object.keys(result).filter((key) => key.toLowerCase() === 'path');
  const pathKey = platform === 'win32'
    ? (pathKeys.includes('Path') ? 'Path' : pathKeys.at(-1) ?? 'PATH')
    : 'PATH';
  if (platform === 'win32') {
    for (const key of pathKeys) if (key !== pathKey) delete result[key];
  }
  const delimiter = platform === 'win32' ? ';' : ':';
  const bundled = [...new Set(runtime.pathDirectories.filter((value) => typeof value === 'string' && value))];
  const existing = String(result[pathKey] ?? '')
    .split(delimiter)
    .filter((entry) => entry && !bundled.some((candidate) => samePathEntry(entry, candidate, platform)));
  result[pathKey] = [...bundled, ...existing].join(delimiter);
  return result;
};
