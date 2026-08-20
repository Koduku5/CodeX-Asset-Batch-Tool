import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import {
  NODE_MODULE_ROOTS,
  discoverNodeModules
} from '../tools/check-node-modules.mjs';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const moduleExtensions = new Set(['.cjs', '.js', '.mjs']);
const toPosixPath = (value) => value.replaceAll('\\', '/');

test('automatic Node syntax discovery covers every source module', async () => {
  const { stdout } = await execFileAsync(
    'git',
    [
      'ls-files',
      '--cached',
      '--others',
      '--exclude-standard',
      '-z',
      '--',
      ...NODE_MODULE_ROOTS
    ],
    { cwd: root, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }
  );
  const candidates = stdout
    .split('\0')
    .filter(Boolean)
    .map(toPosixPath)
    .filter((relativePath) => moduleExtensions.has(path.extname(relativePath).toLowerCase()));
  const expected = (await Promise.all(candidates.map(async (relativePath) => {
    try {
      await access(path.join(root, relativePath));
      return relativePath;
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  })))
    .filter(Boolean)
    .sort((left, right) => left.localeCompare(right));
  const discovered = await discoverNodeModules(root);

  assert.deepEqual(discovered, expected);
  assert.equal(new Set(discovered).size, discovered.length, 'module discovery must not duplicate paths');
  for (const required of [
    'engine/scripts/lib/image-revision/receipt-contracts.mjs',
    'src/server/codex-agent/asset-engine-resolver-client.mjs',
    'src/server/codex-agent/asset-engine-version.mjs',
    'src/server/gallery/index-cache.mjs',
    'src/server/storage/atomic-json-file.mjs',
    'src/ui/features/prompt-studio/templates/template-drafts.mjs',
    'tools/check-codex-runtime.mjs'
  ]) {
    assert.ok(discovered.includes(required), `automatic syntax scan omitted ${required}`);
  }
});

test('the full check uses automatic Node and Python module discovery', async () => {
  const packageJson = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  assert.equal(packageJson.scripts['check:node-syntax'], 'node tools/check-node-modules.mjs');
  assert.match(packageJson.scripts.check, /npm run check:node-syntax/u);
  assert.equal(
    packageJson.scripts['check:engine-python'],
    'powershell -NoProfile -ExecutionPolicy Bypass -File engine/scripts/commands/python.ps1 -I -m compileall -q -f engine/scripts engine/asset_evidence_compiler'
  );
  assert.equal(
    packageJson.scripts['check:python-dependencies'],
    'powershell -NoProfile -ExecutionPolicy Bypass -File engine/scripts/commands/python.ps1 -I tools/check-python-environment.py --include-experiments'
  );
  assert.equal(
    Object.values(packageJson.scripts).some((command) => command.includes('node --check')),
    false,
    'package scripts must not maintain manual Node syntax file lists'
  );
  assert.equal(packageJson.scripts['check:server:modules'], 'npm run check:node-syntax');
  assert.equal(
    packageJson.scripts['check:remediation-modules'],
    'npm run check:node-syntax && npm run check:engine-python'
  );
});
