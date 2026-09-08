import assert from 'node:assert/strict';
import { mkdtemp, realpath, lstat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { createDemoRoutes } from './routes.mjs';
const temporaryBase = await realpath(tmpdir());
const root = await mkdtemp(join(temporaryBase, 'ka-demo-check-'));
const identity = await lstat(root, { bigint: true });
const route = await createDemoRoutes(resolve(import.meta.dirname, '../..'), root);
async function call(path) {
  const request = Readable.from([]); request.method = 'GET'; request.url = path;
  let text = ''; const response = new Writable({ write(chunk, encoding, done) { text += chunk; done(); } });
  response.setHeader = () => {};
  response.writeHead = () => {};
  await route(request, response, new URL(path, 'http://127.0.0.1:4173'));
  return JSON.parse(text);
}
const workbench = await call('/__demo/api/projects/review-fixture/production-workbench');
assert.ok(workbench.data.assets.some((asset) => asset.assetName.includes('黑帽')));
assert.ok(workbench.data.assets.some((asset) => asset.assetName.includes('小明')));
const images = await call('/__demo/api/projects/p/gallery');
const startup = {};
for (const resource of ['styles', 'revisions', 'derivation-batches', 'revision-history', 'derivation-presets']) {
  const result = await call(`/__demo/api/projects/p/gallery/${resource}`);
  assert.equal(result.ok, true, `${resource} must be available`);
  assert.ok(result.data, `${resource} must return its real route data`);
  startup[resource] = 'passed';
}
const school = images.data.assets.find((asset) => asset.assetName === '小明（校服）');
const imported = images.data.assets.find((asset) => asset.assetType === 'external');
assert.ok(school.versionCount >= 3);
assert.ok(school.pendingReviewCount >= 2);
assert.ok(imported);
const detail = await call(`/__demo/api/projects/p/gallery/${school.currentImageId}`);
assert.match(detail.data.prompt, /示例生成提示词/);
const importedDetail = await call(`/__demo/api/projects/p/gallery/${imported.currentImageId}`);
assert.equal(importedDetail.data.promptAvailable, false);
await assert.rejects(call('/__demo/api/projects/real-project/gallery'), /未接入隔离演示/);
await assert.rejects(call('/__demo/api/projects/review-fixture/production-workbench/production/generate'), /不启动模型/);
console.log(JSON.stringify({ workbenchAssets: workbench.data.assets.length, galleryAssets: images.data.assets.length,
  schoolVersions: school.versionCount, pendingReviews: school.pendingReviewCount,
  prompt: detail.data.prompt, importedPromptAvailable: importedDetail.data.promptAvailable, startup, isolated: true }, null, 2));
const current = await lstat(root, { bigint: true });
assert.equal(dirname(root), temporaryBase);
assert.ok(!current.isSymbolicLink() && current.ino === identity.ino && current.dev === identity.dev);
await rm(root, { recursive: true, force: true });
