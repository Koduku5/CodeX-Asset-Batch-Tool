import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm, rename, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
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
import { writeCurrentFormalAssets } from '../src/server/screenplay-pipeline/current-formal-assets.mjs';
import { screenplayStoragePaths } from '../engine/scripts/lib/project-storage-layout.mjs';
import { createGalleryImagegenLanePort } from '../src/server/imagegen-production-lane-ports.mjs';
import { Readable } from 'node:stream';
import * as http from '../src/server/server-http.mjs';
import { createGalleryApiRouteHandler } from '../src/server/routes/api/gallery-api-routes.mjs';
import { GalleryAdapter } from '../src/ui/services/gallery-adapter.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const revisedPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');
const hash = (value) => createHash('sha256').update(value).digest('hex');
const put = async (root, relative, bytes) => {
  await mkdir(dirname(join(root, relative)), { recursive: true });
  await writeFile(join(root, relative), bytes);
};
const run = async (script, args) => JSON.parse((await promisify(execFile)(process.execPath,
  [fileURLToPath(new URL(`../engine/scripts/pipeline/${script}.mjs`, import.meta.url)), ...args], { windowsHide: true })).stdout);
const complete = async (f, batch, bytes = png, beforeReconcile = async () => {}) => {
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
  await beforeReconcile(job);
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
    preparePromptRedraw: async () => ({ submittedPrompt: '重绘该产物，保留归属', source: 'historical_prompt', diff: '修正背景' }),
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

test('adopted product deletion and restore keep different PNG delivery bytes consistent and remain operable', async (t) => {
  const f = await fixture(t);
  const batch = await f.revisions().createDerivation({ projectId: 'p', imageIds: [f.imageId], instruction: '细节参考', requestId: 'f'.repeat(32) });
  const first = await complete(f, batch);
  const initialState = JSON.parse(await readFile(join(f.root, '.ka/state/gallery/current.json'), 'utf8'));
  assert.ok(initialState.outputIdentityByGroup[batch.targets[0].groupId], 'first publication must own its output before adoption');
  const repair = await f.revisions().createBatch({ projectId: 'p', imageIds: batch.imageIds, instruction: '改照明', requestId: '1'.repeat(32) });
  await complete(f, repair, revisedPng);
  await f.gallery.setCurrent({ projectId: 'p', imageId: repair.imageIds[0], operationId: '2'.repeat(32) });
  assert.deepEqual(await readFile(first.outputPath), revisedPng);
  const deleted = await f.gallery.deleteImages({ projectId: 'p', imageId: repair.imageIds[0], scope: 'branch' });
  assert.deepEqual(await readFile(first.outputPath), png);
  await f.gallery.restoreTrash({ projectId: 'p', deletionId: deleted.deletionId });
  await f.gallery.setCurrent({ projectId: 'p', imageId: repair.imageIds[0], operationId: '3'.repeat(32) });
  assert.deepEqual(await readFile(first.outputPath), revisedPng);
});

test('an external same-byte replacement of a known product output is never reclaimed', async (t) => {
  const f = await fixture(t);
  const batch = await f.revisions().createDerivation({ projectId: 'p', imageIds: [f.imageId], instruction: '独立产物所有权', requestId: '4'.repeat(32) });
  const first = await complete(f, batch);
  const repair = await f.revisions().createBatch({ projectId: 'p', imageIds: batch.imageIds, instruction: '修改照明', requestId: '5'.repeat(32) });
  await complete(f, repair, revisedPng);
  const replacement = `${first.outputPath}.external`;
  await writeFile(replacement, png);
  await unlink(first.outputPath);
  await rename(replacement, first.outputPath);
  const restarted = createGalleryService({ resolveProjectRoot: async () => f.root });
  await assert.rejects(restarted.setCurrent({ projectId: 'p', imageId: repair.imageIds[0], operationId: '6'.repeat(32) }), { code: 'GALLERY_CURRENT_OUTPUT_CONFLICT' });
  assert.deepEqual(await readFile(first.outputPath), png);
  const state = JSON.parse(await readFile(join(f.root, '.ka/state/gallery/current.json'), 'utf8'));
  assert.equal(state.currentByGroup[batch.targets[0].groupId], batch.imageIds[0]);
  assert.equal(state.unownedOutputByGroup[batch.targets[0].groupId], batch.imageIds[0]);
});

test('a replacement after executor completion but before first gallery read is not owned', async (t) => {
  const f = await fixture(t);
  const batch = await f.revisions().createDerivation({ projectId: 'p', imageIds: [f.imageId], instruction: '首次交接', requestId: '4'.repeat(32) });
  const first = await complete(f, batch, png, async (job) => {
    await writeFile(`${job.outputPath}.external`, png);
    await unlink(job.outputPath);
    await rename(`${job.outputPath}.external`, job.outputPath);
  });
  const state = JSON.parse(await readFile(join(f.root, '.ka/state/gallery/current.json'), 'utf8'));
  assert.equal(state.outputIdentityByGroup[batch.targets[0].groupId], undefined);
  assert.equal(state.unownedOutputByGroup[batch.targets[0].groupId], batch.imageIds[0]);
  const repair = await f.revisions().createBatch({ projectId: 'p', imageIds: batch.imageIds, instruction: '修改照明', requestId: '5'.repeat(32) });
  await complete(f, repair, revisedPng);
  await assert.rejects(f.gallery.setCurrent({ projectId: 'p', imageId: repair.imageIds[0], operationId: '6'.repeat(32) }), { code: 'GALLERY_CURRENT_OUTPUT_CONFLICT' });
  assert.deepEqual(await readFile(first.outputPath), png);
});

test('deleting and restoring an entire adopted product republishes its own stable output', async (t) => {
  const f = await fixture(t);
  const batch = await f.revisions().createDerivation({ projectId: 'p', imageIds: [f.imageId], instruction: '整组恢复', requestId: '7'.repeat(32) });
  const first = await complete(f, batch);
  const repair = await f.revisions().createBatch({ projectId: 'p', imageIds: batch.imageIds, instruction: '返修', requestId: '8'.repeat(32) });
  await complete(f, repair, revisedPng);
  await f.gallery.setCurrent({ projectId: 'p', imageId: repair.imageIds[0], operationId: '9'.repeat(32) });
  const deleted = await f.gallery.deleteImages({ projectId: 'p', imageId: batch.imageIds[0], scope: 'branch' });
  await f.gallery.restoreTrash({ projectId: 'p', deletionId: deleted.deletionId });
  assert.deepEqual(await readFile(first.outputPath), revisedPng);
  await f.gallery.setCurrent({ projectId: 'p', imageId: batch.imageIds[0], operationId: 'a'.repeat(32) });
  assert.deepEqual(await readFile(first.outputPath), png);
});

test('Prompt redraw of an independent product retains its owner through preparation and real publication', async (t) => {
  const f = await fixture(t);
  const batch = await f.revisions().createDerivation({ projectId: 'p', imageIds: [f.imageId], instruction: '细节参考', requestId: '4'.repeat(32) });
  await complete(f, batch);
  const redraw = await f.revisions().createBatch({ projectId: 'p', imageIds: batch.imageIds, mode: 'prompt_redraw', instruction: '重绘背景', requestId: '5'.repeat(32) });
  let item;
  for (let attempt = 0; attempt < 100; attempt++) {
    item = (await readImageRevisionQueue(f.root)).items.find((value) => value.imageId === redraw.imageIds[0]);
    if (item.preparation?.status === 'ready') break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(item.imageOwner?.productId, batch.targets[0].groupId);
  const job = await complete(f, redraw, revisedPng);
  assert.deepEqual(job.referenced_image_paths, [], 'Prompt redraw uses the selected image for SDK analysis, not implicit ImageGen input');
  const group = await f.gallery.getImageGroup({ projectId: 'p', groupId: batch.targets[0].groupId });
  assert.equal(group.currentVersionId, batch.imageIds[0]);
  assert.equal(group.historyVersions[0].imageId, redraw.imageIds[0]);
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

test('public adapter and API accept editable presets and free requirements and read independent product histories', async (t) => {
  const f = await fixture(t);
  const handler = createGalleryApiRouteHandler(http);
  const adapter = new GalleryAdapter({ fetchImpl: async (url, init) => {
    const request = Object.assign(Readable.from(init.body ? [Buffer.from(init.body)] : []), { method: init.method, url, headers: { 'content-type': 'application/json' } });
    let status, body;
    await handler(request, { writeHead: (value) => { status = value; }, end: (value) => { body = value; } }, url.split('?')[0],
      { galleryService: f.gallery, galleryRevisionService: f.revisions() });
    return { ok: status >= 200 && status < 300, status, json: async () => JSON.parse(body) };
  } });
  const presets = await adapter.listDerivationPresets({ projectId: 'p' });
  assert.match(presets.presets[0].instruction, /正面/u);
  for (const [presetId, requestId] of [[null, 'c'], ['character-turnaround', 'd'], ['character-turnaround', 'e']]) {
    const batch = await adapter.createDerivation({ projectId: 'p', imageIds: [f.imageId], presetId,
      instruction: '使用选定图片制作参考图，灰色背景。', parameters: { aspectRatio: '1:1' }, requestId: requestId.repeat(32) });
    await complete(f, batch);
    const group = await adapter.getImageGroup({ projectId: 'p', groupId: batch.targets[0].groupId });
    assert.equal(group.currentVersion.sourceImageId, f.imageId);
  }
  assert.equal((await adapter.listImageGroups({ projectId: 'p', assetId: 'CHAR-001-EP1' })).groups.length, 4);
  assert.equal((await adapter.listPage({ projectId: 'p', types: ['characters'] })).assets.length, 1);
  assert.equal((await adapter.listVersions({ projectId: 'p', assetId: 'CHAR-001-EP1' })).versions.length, 4);
});


test('server-owned production lane claims, retries and publishes independent products with their frozen ownership', async (t) => {
  const f = await fixture(t);
  const batch = await f.revisions().createDerivation({ projectId: 'p', imageIds: [f.imageId], instruction: '生产通道细节参考', requestId: '6'.repeat(32) });
  const item = (await readImageRevisionQueue(f.root)).items[0];
  const port = createGalleryImagegenLanePort({ lane: 'gallery-derivation',
    galleryRevisionSupervisor: { listPendingActions: async () => [], beginManagedDispatch: async () => ({ pending: 1 }) },
    resolveProjectRecord: async () => ({ rootPath: f.root, identity: item.projectRootIdentity, metadata: { projectId: 'p' } }) });
  const execution = await port.beginExecution({ projectId: 'p', batchId: batch.batchId });
  const fence = { projectId: 'p', lane: execution.lane, executionId: execution.executionId, slot: 1,
    claimId: randomUUID(), nonce: randomUUID(), fenceEpoch: 0, runtimeGeneration: 'b'.repeat(32) };
  const claim = await port.claimNext({ execution, slot: 1, claimFence: fence });
  assert.equal(claim.queueItemKey, item.imageId);
  assert.equal((await port.rehydrateClaim({ execution, claimFence: fence })).queueItemKey, item.imageId);
  await assert.rejects(f.gallery.deleteImages({ projectId: 'p', imageId: f.imageId, scope: 'branch' }), (error) => /IN_USE|ACTIVE/.test(error.code));
  const sessionId = '019f7d28-1b8c-7de1-a6ed-a317330fe8b9';
  const callId = 'exec-0d65b63d-8925-47b4-b695-fbf755f502d8';
  const generatedImageRoot = join(f.root, 'provider/generated_images');
  const generatedPath = join(generatedImageRoot, sessionId, `${callId}.png`);
  const sessionRoot = join(f.root, 'provider/sessions');
  await mkdir(dirname(generatedPath), { recursive: true }); await mkdir(sessionRoot, { recursive: true });
  await writeFile(generatedPath, revisedPng);
  await writeFile(join(sessionRoot, `${sessionId}.jsonl`), JSON.stringify({ timestamp: new Date().toISOString(),
    type: 'event_msg', payload: { type: 'image_generation_end', status: 'completed', call_id: callId,
      saved_path: generatedPath, revised_prompt: item.effectivePrompt } }) + '\n');
  const settle = { execution, slot: 1, claimFence: fence, generatedPath, pngSha256: hash(revisedPng),
    generatedImageRoot, sessionRoots: [sessionRoot], withProjectIntegrityClear: (operation) => operation({ test: true }) };
  await port.settleCompleted(settle);
  await port.settleCompleted(settle);
  const restarted = createGalleryService({ resolveProjectRoot: async () => f.root });
  await restarted.reconcile({ projectId: 'p' });
  const group = await restarted.getImageGroup({ projectId: 'p', groupId: item.imageOwner.productId });
  assert.equal(group.currentVersionId, item.imageId); assert.equal(group.historyVersions.length, 0);
  assert.equal(group.currentVersion.sourceImageId, f.imageId);
  assert.deepEqual((await restarted.readImage({ projectId: 'p', imageId: item.imageId })).bytes, revisedPng);
  assert.deepEqual(await f.revisions().createDerivation({ projectId: 'p', imageIds: [f.imageId], instruction: '生产通道细节参考', requestId: '6'.repeat(32) }), batch);
});


for (const stage of ['after_trash_persist', 'after_group_persist', 'after_restore_trash_persist', 'after_restore_group_persist']) {
  test(`independent product lifecycle restart recovers ${stage}`, async (t) => {
    const f = await fixture(t);
    const batch = await f.revisions().createDerivation({ projectId: 'p', imageIds: [f.imageId], instruction: '恢复窗口', requestId: 'b'.repeat(32) });
    const first = await complete(f, batch);
    const repair = await f.revisions().createBatch({ projectId: 'p', imageIds: batch.imageIds, instruction: '改色', requestId: 'c'.repeat(32) });
    await complete(f, repair, revisedPng);
    await f.gallery.setCurrent({ projectId: 'p', imageId: repair.imageIds[0], operationId: 'd'.repeat(32) });
    const crashing = createGalleryService({ resolveProjectRoot: async () => f.root, dependencies: { lifecycleFault: async (candidate) => {
      if (candidate === stage) throw Object.assign(new Error('simulated product crash'), { simulateProcessCrash: true });
    } } });
    const restore = stage.startsWith('after_restore');
    if (restore) {
      const deleted = await f.gallery.deleteImages({ projectId: 'p', imageId: batch.imageIds[0], scope: 'branch' });
      await assert.rejects(crashing.restoreTrash({ projectId: 'p', deletionId: deleted.deletionId }), /simulated product crash/);
    } else await assert.rejects(crashing.deleteImages({ projectId: 'p', imageId: repair.imageIds[0], scope: 'branch' }), /simulated product crash/);
    const restarted = createGalleryService({ resolveProjectRoot: async () => f.root });
    await restarted.reconcile({ projectId: 'p' });
    const group = await restarted.getImageGroup({ projectId: 'p', groupId: batch.targets[0].groupId });
    assert.equal(group.currentVersionId, restore ? repair.imageIds[0] : batch.imageIds[0]);
    assert.deepEqual(await readFile(first.outputPath), restore ? revisedPng : png);
    if (restore) await restarted.setCurrent({ projectId: 'p', imageId: batch.imageIds[0], operationId: 'e'.repeat(32) });
    assert.deepEqual((await restarted.readImage({ projectId: 'p', imageId: f.imageId })).bytes, png);
  });
}


test('series-bound products preserve confirmed style and formal files and remain browsable without their source', async (t) => {
  const f = await fixture(t);
  const asset = { assetId: 'CHAR-001-EP1', category: 'characters', assetName: '小明（校服）',
    scriptSetting: '校服少年', appearanceCount: 1, sourceOrder: 1, productionNotes: '保留校服' };
  await writeCurrentFormalAssets(f.root, { expectedSha256: null, operationId: 'fixture', assets: [asset] });
  const usagePath = join(f.root, 'cache/screenplay/series-usage.json');
  await writeFile(usagePath, JSON.stringify({ version: 1, settings: { seriesId: 'series-a', seasonNumber: 2 },
    assets: [{ ...asset, internalEntityId: 'person-1', internalAssetId: 'uniform-1', entityName: '小明',
      isDefault: true, decision: 'reuse', reason: '沿用校服' }] }));
  const formalPath = screenplayStoragePaths(join(f.root, 'cache/screenplay')).formalAssets;
  const formalBefore = await readFile(formalPath), usageBefore = await readFile(usagePath);
  const before = await f.gallery.listStyles({ projectId: 'p' });
  const batch = await f.revisions().createDerivation({ projectId: 'p', imageIds: [f.imageId], instruction: '第二季局部参考', requestId: 'f'.repeat(32) });
  await complete(f, batch);
  const item = (await readImageRevisionQueue(f.root)).items[0];
  assert.equal(item.imageOwner.galleryStyleId, before.styles[0].galleryStyleId);
  assert.equal(before.styles[0].creationSource.seasonNumber, 2);
  await f.gallery.deleteImages({ projectId: 'p', imageId: f.imageId, scope: 'branch' });
  const after = await f.gallery.listStyles({ projectId: 'p' });
  assert.equal(after.styles.length, before.styles.length);
  assert.equal(after.styles[0].currentImageId, null);
  assert.equal(after.styles[0].coverImageId, item.imageId);
  assert.equal(after.styles[0].images[0].sourceReference.imageId, f.imageId);
  const page = await f.gallery.listVersions({ projectId: 'p', assetId: asset.assetId });
  assert.equal(page.asset.currentImageId, item.imageId);
  assert.deepEqual(await readFile(formalPath), formalBefore);
  assert.deepEqual(await readFile(usagePath), usageBefore);
});
