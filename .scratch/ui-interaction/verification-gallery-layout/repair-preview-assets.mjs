// One-off, offline repair of this preview's untouched bundled prompt snapshot.
// The development server must be stopped. No project or custom prompt is updated.
import assert from 'node:assert/strict';
import { copyFile, lstat, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createSoftwareWorkspace } from '../../../src/server/software-workspace.mjs';
import { buildTreeManifest, readTreeManifest, sameTreeManifest, writeTreeManifest } from '../../../src/server/software-workspace/shared-assets.mjs';
import { assertSafeTargetChain } from '../../../src/server/software-workspace/path-safety.mjs';
import { renameWithRetry } from '../../../src/server/software-workspace/rename-retry.mjs';

const workspace = createSoftwareWorkspace();
assert.equal(workspace.softwareRoot, resolve('.local'));
const limits = () => ({ files: 0, bytes: 0, maxFiles: workspace.maxRuntimeFiles, maxBytes: workspace.maxRuntimeBytes });
const targetManifest = await buildTreeManifest(workspace.sharedAssetsRoot, 'preview snapshot', limits());
const recorded = await readTreeManifest(workspace.sharedAssetsManifestPath);
const sourceRoot = join(workspace.engineRoot, 'assets');
const sourceManifest = await buildTreeManifest(sourceRoot, 'bundled source', limits());
assert(sameTreeManifest(targetManifest, recorded), 'Refuse to overwrite customized snapshot');
const prior = new Map(targetManifest.entries.map((entry) => [entry.path, entry]));
const next = new Map(sourceManifest.entries.map((entry) => [entry.path, entry]));
assert(targetManifest.entries.every((entry) => next.has(entry.path)), 'No removal is allowed');
const changed = sourceManifest.entries.filter((entry) => JSON.stringify(entry) !== JSON.stringify(prior.get(entry.path)));
assert(changed.every((entry) => entry.type === 'file' && prior.get(entry.path)?.type === 'file'), 'Only existing regular files may change');
const digest = (value) => createHash('sha256').update(value).digest('hex');
const plan = [];
for (const entry of changed) {
  const target = join(workspace.sharedAssetsRoot, entry.path);
  await assertSafeTargetChain(workspace.softwareRoot, target, 'preview prompt');
  const before = await readFile(target);
  const after = await readFile(join(sourceRoot, entry.path));
  assert.equal(digest(before), prior.get(entry.path).sha256);
  assert.equal(digest(after), entry.sha256);
  plan.push({ entry, target, before, after });
}
if (!process.argv.includes('--apply')) {
  console.log(JSON.stringify({ dryRun: true, files: plan.map(({ entry }) => entry.path) }));
  process.exit(0);
}
const backup = await mkdtemp(join(tmpdir(), 'ka-preview-assets-backup-'));
await copyFile(workspace.sharedAssetsManifestPath, join(backup, 'recorded-manifest.json'), constants.COPYFILE_EXCL);
for (const [index, item] of plan.entries()) await writeFile(join(backup, `${index}.md`), item.before, { flag: 'wx' });
await writeFile(join(backup, 'plan.json'), JSON.stringify(plan.map(({ entry }, index) => ({ index, path: entry.path })), null, 2), { flag: 'wx' });
console.log(JSON.stringify({ backup, files: plan.length }));
const installed = [];
const replaceFile = async (item, bytes, expected) => {
  await assertSafeTargetChain(workspace.softwareRoot, item.target, 'preview prompt');
  const identity = await lstat(item.target);
  assert(identity.isFile() && !identity.isSymbolicLink());
  assert.equal(digest(await readFile(item.target)), digest(expected));
  const stage = `${item.target}.repair-${randomUUID()}`;
  await writeFile(stage, bytes, { flag: 'wx' });
  await renameWithRetry(stage, item.target, { renameImpl: async (from, to) => {
    await assertSafeTargetChain(workspace.softwareRoot, to, 'preview prompt');
    const current = await lstat(to);
    assert.equal(current.ino, identity.ino);
    assert.equal(current.dev, identity.dev);
    assert.equal(digest(await readFile(to)), digest(expected));
    await rename(from, to);
  } });
};
try {
  for (const item of plan) { await replaceFile(item, item.after, item.before); installed.push(item); }
  assert(sameTreeManifest(await buildTreeManifest(workspace.sharedAssetsRoot, 'updated snapshot', limits()), sourceManifest));
  await writeTreeManifest(workspace.softwareRoot, workspace.sharedAssetsManifestPath, sourceManifest);
  await workspace.initialize();
  console.log('PASS: bundled snapshot updated; original initializer succeeds; project files untouched');
} catch (error) {
  for (const item of installed.reverse()) await replaceFile(item, item.before, item.after);
  await writeTreeManifest(workspace.softwareRoot, workspace.sharedAssetsManifestPath, recorded);
  throw error;
}
