import { readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relativePath) => readFile(path.join(root, relativePath), 'utf8');
const capture = (source, pattern, label) => {
  const value = source.match(pattern)?.groups?.version;
  if (!value) throw new Error(`Unable to read ${label} version.`);
  return value;
};

export async function collectVersionSources() {
  const [rootPackageText, rootLockText, sidecarPackageText, sidecarLockText, desktop, installer, readme] = await Promise.all([
    read('package.json'),
    read('package-lock.json'),
    read('packaging/sidecar/package.json'),
    read('packaging/sidecar/package-lock.json'),
    read('desktop/PromptStudio.Desktop/PromptStudio.Desktop.csproj'),
    read('packaging/installer.iss'),
    read('README.md'),
  ]);
  const rootPackage = JSON.parse(rootPackageText);
  const rootLock = JSON.parse(rootLockText);
  const sidecarPackage = JSON.parse(sidecarPackageText);
  const sidecarLock = JSON.parse(sidecarLockText);
  return Object.freeze({
    'package.json': rootPackage.version,
    'package-lock.json': rootLock.version,
    'package-lock root': rootLock.packages?.['']?.version,
    'sidecar package.json': sidecarPackage.version,
    'sidecar package-lock.json': sidecarLock.version,
    'sidecar package-lock root': sidecarLock.packages?.['']?.version,
    'desktop Version': capture(desktop, /<Version>(?<version>\d+\.\d+\.\d+)<\/Version>/u, 'desktop'),
    'desktop AssemblyVersion': capture(desktop, /<AssemblyVersion>(?<version>\d+\.\d+\.\d+)\.0<\/AssemblyVersion>/u, 'desktop assembly'),
    'desktop FileVersion': capture(desktop, /<FileVersion>(?<version>\d+\.\d+\.\d+)\.0<\/FileVersion>/u, 'desktop file'),
    'installer.iss': capture(installer, /#define MyAppVersion "(?<version>\d+\.\d+\.\d+)"/u, 'installer'),
    'README.md': capture(readme, /^当前版本：`(?<version>\d+\.\d+\.\d+)`/mu, 'README'),
  });
}

export function assertVersionConsistency(sources) {
  const expected = sources['package.json'];
  if (!/^\d+\.\d+\.\d+$/u.test(String(expected ?? ''))) {
    throw new Error(`Invalid root package version: ${expected}`);
  }
  const mismatches = Object.entries(sources).filter(([, value]) => value !== expected);
  if (mismatches.length) {
    throw new Error(`Release version mismatch; expected ${expected}: ${mismatches.map(([name, value]) => `${name}=${value}`).join(', ')}`);
  }
  return expected;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const sources = await collectVersionSources();
  const version = assertVersionConsistency(sources);
  process.stdout.write(`VERSION_CONSISTENT=${version}\n`);
}
