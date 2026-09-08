import { spawn } from 'node:child_process';
import { lstat, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';


const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const testsRoot = path.join(repositoryRoot, 'tests');
// Mutable fixture trees must not enter the repository's recursive editor/dev
// watchers: Windows cannot rename an ancestor of a watched child directory.
const temporaryBase = await realpath(tmpdir());
const temporaryRoot = await mkdtemp(path.join(temporaryBase, 'ka-node-tests-'));
const temporaryIdentity = await lstat(temporaryRoot, { bigint: true });

const testFiles = (await readdir(testsRoot, { withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name.endsWith('.test.mjs'))
  .map((entry) => `tests/${entry.name}`)
  .sort((left, right) => left.localeCompare(right, 'en-US'));

let exitCode = 1;
try {
  exitCode = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      '--test',
      '--test-concurrency=4',
      ...process.argv.slice(2),
      ...testFiles,
    ], {
      cwd: repositoryRoot,
      env: {
        ...process.env,
        TEMP: temporaryRoot,
        TMP: temporaryRoot,
        TMPDIR: temporaryRoot,
      },
      stdio: 'inherit',
      windowsHide: true,
    });
    child.once('error', reject);
    child.once('close', (code) => resolve(Number.isInteger(code) ? code : 1));
  });
} finally {
  const cleanupIdentity = await lstat(temporaryRoot, { bigint: true });
  if (!path.isAbsolute(temporaryRoot) || path.dirname(temporaryRoot) !== temporaryBase
    || !path.basename(temporaryRoot).startsWith('ka-node-tests-')
    || cleanupIdentity.isSymbolicLink() || !cleanupIdentity.isDirectory()
    || cleanupIdentity.dev !== temporaryIdentity.dev || cleanupIdentity.ino !== temporaryIdentity.ino) {
    throw new Error('Refusing to clean a test directory outside this run ownership');
  }
  await rm(temporaryRoot, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  });
}

process.exitCode = exitCode;
