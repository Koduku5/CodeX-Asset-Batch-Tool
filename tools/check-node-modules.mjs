import { spawn } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const NODE_MODULE_ROOTS = Object.freeze([
  'src',
  'engine/scripts',
  'tools'
]);

const MODULE_EXTENSIONS = new Set(['.cjs', '.js', '.mjs']);
const IGNORED_DIRECTORIES = new Set([
  '.git',
  '.local',
  '.test-tmp',
  '__pycache__',
  'artifacts',
  'bin',
  'dist',
  'node_modules',
  'obj',
  'workspace'
]);
const modulePath = fileURLToPath(import.meta.url);
const repositoryRoot = path.resolve(path.dirname(modulePath), '..');

const toPosixPath = (value) => value.replaceAll('\\', '/');

async function walkModules(root, relativeDirectory, result) {
  const directory = path.join(root, relativeDirectory);
  const entries = await readdir(directory, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    const relativePath = toPosixPath(path.join(relativeDirectory, entry.name));
    if (entry.isSymbolicLink()) {
      throw new Error(`Node syntax scan refuses symbolic links: ${relativePath}`);
    }
    if (entry.isDirectory()) {
      if (!IGNORED_DIRECTORIES.has(entry.name)) {
        await walkModules(root, relativePath, result);
      }
      continue;
    }
    if (entry.isFile() && MODULE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      result.push(relativePath);
    }
  }
}

export async function discoverNodeModules(root = repositoryRoot) {
  const resolvedRoot = path.resolve(root);
  const result = [];
  for (const relativeDirectory of NODE_MODULE_ROOTS) {
    await walkModules(resolvedRoot, relativeDirectory, result);
  }
  return result.sort((left, right) => left.localeCompare(right));
}

const checkModule = (root, relativePath) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, ['--check', path.join(root, relativePath)], {
    cwd: root,
    shell: false,
    stdio: 'inherit',
    windowsHide: true
  });
  child.once('error', reject);
  child.once('close', (exitCode, signal) => {
    if (exitCode === 0) resolve();
    else reject(new Error(
      `Node syntax check failed for ${relativePath} (${signal || `exit ${exitCode}`})`
    ));
  });
});

export async function checkNodeModules(root = repositoryRoot) {
  const resolvedRoot = path.resolve(root);
  const modules = await discoverNodeModules(resolvedRoot);
  for (const relativePath of modules) {
    await checkModule(resolvedRoot, relativePath);
  }
  return modules;
}

if (path.resolve(process.argv[1] || '') === modulePath) {
  try {
    const modules = await checkNodeModules(repositoryRoot);
    process.stdout.write(`NODE_MODULE_SYNTAX_OK=${modules.length}\n`);
  }
  catch (error) {
    process.stderr.write(`${String(error?.message || error)}\n`);
    process.exitCode = 1;
  }
}
