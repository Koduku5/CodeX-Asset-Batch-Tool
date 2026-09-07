import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { createGalleryService } from '../src/server/gallery-service.mjs';
import { createGalleryRevisionService } from '../src/server/gallery-revision-service.mjs';
import { ensureCurrentProjectLayoutV4 } from '../src/server/project-storage/current-project-layout.mjs';
import { readImageRevisionQueue } from '../engine/scripts/lib/image-revision/queue-store.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { getImageRevisionPaths } from '../engine/scripts/lib/image-revision/paths.mjs';
import { makeImageRevisionWorkerReceipt, writeImageRevisionWorkerReceipt } from '../engine/scripts/lib/image-revision/receipt-contracts.mjs';
import { makeImagegenPromptEvidence, writeImagegenPromptEvidence } from '../engine/scripts/lib/imagegen-prompt-evidence.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const hash = (value) => createHash('sha256').update(value).digest('hex');
const put = async (root, relative, bytes) => {
  await mkdir(dirname(join(root, relative)), { recursive: true });
  await writeFile(join(root, relative), bytes);
};
const run = async (script, args) => JSON.parse((await promisify(execFile)(process.execPath,
  [fileURLToPath(new URL(`../engine/scripts/pipeline/${script}.mjs`, import.meta.url)), ...args], { windowsHide: true })).stdout);
const complete = async (f, batch, bytes = png) => {
  const { job } = await run('get_next_image_revision_job', [f.root, '--batch-id', batch.batchId]);
  const paths = getImageRevisionPaths(f.root);
  await writeFile(job.outputPath, bytes);
  await writeImagegenPromptEvidence({ evidenceRoot: paths.revisionCacheDir, evidencePath: paths.promptEvidencePath,
    evidence: makeImagegenPromptEvidence({ claimType: 'revision', claimId: job.imageId, nonce: job.workerReceipt.nonce,
      sessionId: '019f7d28-1b8c-7de1-a6ed-a317330fe8b9', callId: 'exec-0d65b63d-8925-47b4-b695-fbf755f502d8',
      eventTimestamp: new Date().toISOString(), savedImageSha256: hash(bytes), revisedPrompt: job.effectivePrompt }) });
  await writeImageRevisionWorkerReceipt(paths, makeImageRevisionWorkerReceipt({ nonce: job.workerReceipt.nonce,
    imageId: job.imageId, status: 'completed', outputPath: job.outputRelativePath, usedPrompt: job.effectivePrompt }));
  assert.equal((await run('update_image_revision_progress', [f.root, job.imageId, 'completed'])).status, 'completed');
  await f.gallery.reconcile({ projectId: 'p' });
  return job;
};
const fixture = async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gallery-products-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await ensureCurrentProjectLayoutV4(root);
  const gallery = createGalleryService({ resolveProjectRoot: async () => root });
  const sourcePath = '输出/资产图/角色/CHAR-001-EP1_小明.png';
  await put(root, sourcePath, png);
  const imageId = `img-${hash('source')}`;
  await gallery.registerReceipt({ projectId: 'p', receipt: { imageId, assetId: 'CHAR-001-EP1',
    assetKey: 'characters:CHAR-001-EP1', assetName: '小明（校服）', assetType: 'characters',
    sourcePath, backend: 'builtin', prompt: '旧图校服说明', promptSource: 'exact', inputFingerprint: hash('source-task') } });
  const revisions = () => createGalleryRevisionService({ galleryService: gallery,
    resolveProjectRoot: async () => root, materializeProjectRuntime: async () => {} });
  return { root, gallery, imageId, revisions };
};

test('two derivations of the same use freeze separate product identities and editable exact requests', async (t) => {
  const f = await fixture(t);
  const original = await readFile(join(f.root, `.ka/state/gallery/receipts/${f.imageId}.json`));
  const request = { projectId: 'p', imageIds: [f.imageId], presetId: 'character-turnaround',
    instruction: '三视图使用灰色背景，保留校服。', parameters: { aspectRatio: '3:2' }, requestId: 'a'.repeat(32) };
  const first = await f.revisions().createDerivation(request);
  const second = await f.revisions().createDerivation({ ...request, requestId: 'b'.repeat(32) });
  assert.notEqual(first.targets[0].groupId, second.targets[0].groupId);
  const queue = await readImageRevisionQueue(f.root);
  assert.equal(queue.items.length, 2);
  for (const item of queue.items) {
    assert.equal(item.taskVersion, 5);
    assert.equal(item.parentImageId, null);
    assert.equal(item.sourceReference.imageId, f.imageId);
    assert.equal(item.sourceReference.sha256, hash(png));
    assert.equal(item.imageOwner.productId, (item.batchId === first.batchId ? first : second).targets[0].groupId);
    assert.equal(item.assetId, 'CHAR-001-EP1', 'existing formal binding is retained, no invented asset number');
    assert.match(item.effectivePrompt, /三视图使用灰色背景，保留校服。/u);
    assert.match(item.effectivePrompt, /3:2/u);
  }
  assert.deepEqual(await f.revisions().createDerivation(request), first, 'restart replay reuses the exact task');
  await assert.rejects(f.revisions().createDerivation({ ...request, instruction: '改为白背景' }), { code: 'DERIVATION_REQUEST_CONFLICT' });
  assert.deepEqual(await readFile(join(f.root, `.ka/state/gallery/receipts/${f.imageId}.json`)), original);
});

test('real execution publishes two independent same-purpose products without changing the style main image', async (t) => {
  const f = await fixture(t);
  const first = await f.revisions().createDerivation({ projectId: 'p', imageIds: [f.imageId], presetId: 'character-turnaround', requestId: '1'.repeat(32) });
  const second = await f.revisions().createDerivation({ projectId: 'p', imageIds: [f.imageId], presetId: 'character-turnaround', requestId: '2'.repeat(32) });
  for (const batch of [first, second]) {
    const job = await complete(f, batch);
    assert.deepEqual(job.referenced_image_paths, [join(f.root, (await f.gallery.getRevisionSource({ projectId: 'p', imageId: f.imageId })).sourcePath)]);
    const group = await f.gallery.getImageGroup({ projectId: 'p', groupId: batch.targets[0].groupId });
    assert.equal(group.currentVersionId, batch.imageIds[0]);
    assert.equal(group.currentVersion.parentImageId, null);
    assert.equal(group.currentVersion.sourceImageId, f.imageId);
    assert.deepEqual(group.historyVersions, []);
  }
  const groups = await f.gallery.listImageGroups({ projectId: 'p', assetId: 'CHAR-001-EP1' });
  assert.equal(groups.groups.length, 3);
  assert.equal(groups.groups.find((group) => group.purpose === 'primary').currentVersionId, f.imageId);
});

test('each product keeps candidates and manual choices across consecutive repairs, history derivation and source deletion', async (t) => {
  const f = await fixture(t);
  const derive = (imageId, requestId) => f.revisions().createDerivation({ projectId: 'p', imageIds: [imageId],
    instruction: '制作细节参考图', requestId: requestId.repeat(32) });
  const a = await derive(f.imageId, '3');
  const b = await derive(f.imageId, '4');
  await complete(f, a); await complete(f, b);
  const groupId = a.targets[0].groupId;
  const repair = async (batch, imageId, id) => {
    const revision = await f.revisions().createDerivedGroupRevision({ projectId: 'p',
      groupId: batch.targets[0].groupId, imageId, instruction: '仅修改照明', requestId: id.repeat(32) });
    await complete(f, revision);
    return revision.imageIds[0];
  };
  const a1 = await repair(a, a.imageIds[0], '5');
  const a2 = await repair(a, a1, '6');
  await repair(b, b.imageIds[0], '7');
  let group = await f.gallery.getImageGroup({ projectId: 'p', groupId });
  assert.equal(group.currentVersionId, a.imageIds[0]);
  assert.equal(group.historyVersions.length, 2);
  assert.ok(group.historyVersions.every((version) => version.reviewStatus === 'pending'));
  await f.gallery.setCurrent({ projectId: 'p', imageId: a1, operationId: '8'.repeat(32) });
  group = await f.gallery.getImageGroup({ projectId: 'p', groupId });
  assert.equal(group.currentVersionId, a1);
  const fromAdopted = await derive(a1, '9');
  const fromUnadopted = await derive(a2, 'a');
  for (const batch of [fromAdopted, fromUnadopted]) await complete(f, batch);
  for (const batch of [fromAdopted, fromUnadopted]) {
    const item = (await readImageRevisionQueue(f.root)).items.find((item) => item.imageId === batch.imageIds[0]);
    assert.equal(item.sourceReference.imageId, batch.sourceImageIds[0]);
  }
  const late = await f.revisions().createDerivedGroupRevision({ projectId: 'p', groupId, imageId: a2,
    instruction: '修正局部', requestId: 'b'.repeat(32) });
  await complete(f, late);
  assert.equal((await f.gallery.getImageGroup({ projectId: 'p', groupId })).currentVersionId, a1);
  assert.equal((await f.gallery.getImageGroup({ projectId: 'p', groupId: b.targets[0].groupId })).currentVersionId, b.imageIds[0]);
  await f.gallery.deleteImages({ projectId: 'p', imageId: f.imageId, scope: 'branch' });
  const restarted = createGalleryService({ resolveProjectRoot: async () => f.root });
  assert.equal((await restarted.getImageGroup({ projectId: 'p', groupId })).currentVersionId, a1);
  assert.deepEqual((await restarted.readImage({ projectId: 'p', imageId: fromUnadopted.imageIds[0] })).bytes, png);
});
