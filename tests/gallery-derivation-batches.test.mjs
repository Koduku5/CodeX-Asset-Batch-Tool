import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareStyleFixture } from './support/gallery-style-fixture.mjs';
import { complete, png, revisedPng, fixture, hash, put } from './support/gallery-product-fixture.mjs';
import { readImageRevisionQueue } from '../engine/scripts/lib/image-revision/queue-store.mjs';
import { readDerivationBatches, validateDerivationBatchStore } from '../engine/scripts/lib/image-revision/derivation-batch-store.mjs';
import { claimImageRevisionJob } from '../engine/scripts/lib/image-revision/claim-runtime.mjs';
import { getImageRevisionPaths } from '../engine/scripts/lib/image-revision/paths.mjs';
import { writeCurrentFormalAssets } from '../src/server/screenplay-pipeline/current-formal-assets.mjs';
import { createGalleryRevisionSupervisor } from '../src/server/gallery-revision-supervisor.mjs';
import { createHistoricalDerivationFixture as createGalleryRevisionService } from './support/gallery-legacy-derivation-fixture.mjs';
import { createGalleryImagegenLanePort } from '../src/server/imagegen-production-lane-ports.mjs';
import { writeFile, mkdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { submitFrozenDerivationItem } from '../engine/scripts/lib/image-revision/derivation-queue.mjs';
import { createPooledImageRevisionCoordinatorCapability } from '../engine/scripts/lib/image-revision/pooled-worker.mjs';
import { Readable } from 'node:stream';
import { createGalleryApiRouteHandler } from '../src/server/routes/api/gallery-api-routes.mjs';
import { GalleryAdapter } from '../src/ui/services/gallery-adapter.mjs';
import * as http from '../src/server/server-http.mjs';

const service = (f, options = {}) => createGalleryRevisionService({ galleryService: f.gallery,
  resolveProjectRoot: async () => f.root, materializeProjectRuntime: async () => {}, ...options });

const target = (name) => ({ kind: 'free', name, description: name, identityInstruction: '保留各自的主体身份' });

test('derivation messages follow durable pause and cancellation instead of stale dispatch readiness', async (t) => {
  const f = await prepareStyleFixture(t);
  const supervisor = createGalleryRevisionSupervisor({ resolveProjectRoot: async () => f.root,
    productionCoordinatorEnabled: true,
    scanProjects: async () => [{ rootPath: f.root, metadata: { projectId: 'p' } }], productionCoordinatorEnabled: true });
  const revisions = service(f, { supervisor });
  const batch = await revisions.createDerivationBatch({ projectId: 'p', requestId: '9'.repeat(32),
    instruction: '细节核对', items: [{ source: { imageId: f.imageId } }] });
  const before = await readImageRevisionQueue(f.root);
  assert.match(batch.execution.message, /可以派发/u);
  const paused = await revisions.controlDerivationBatch({ projectId: 'p', batchId: batch.batchId, action: 'pause' });
  assert.equal(paused.status, 'paused');
  assert.match(paused.execution.message, /已暂停/u);
  assert.doesNotMatch(paused.execution.message, /可以派发/u);
  assert.match(paused.items[0].message, /已暂停/u);
  const resumed = await revisions.controlDerivationBatch({ projectId: 'p', batchId: batch.batchId, action: 'resume' });
  assert.match(resumed.execution.message, /可以派发/u);
  const cancelled = await revisions.controlDerivationBatch({ projectId: 'p', batchId: batch.batchId, action: 'cancel' });
  assert.equal(cancelled.status, 'cancelled');
  assert.match(cancelled.execution.message, /已取消/u);
  assert.match(cancelled.items[0].message, /已取消/u);
  assert.doesNotMatch(cancelled.execution.message, /可以派发/u);
  assert.deepEqual(await readImageRevisionQueue(f.root), before);
  await f.unchanged();
  const active = await revisions.createDerivationBatch({ projectId: 'p', requestId: '0'.repeat(32),
    instruction: '在途核对', items: [{ source: { imageId: f.imageId } }] });
  await complete(f, active, png, undefined, async () => {
    const pausing = await revisions.controlDerivationBatch({ projectId: 'p', batchId: active.batchId, action: 'pause' });
    assert.equal(pausing.active, 1);
    assert.match(pausing.execution.message, /暂停收尾中/u);
    const cancelling = await revisions.controlDerivationBatch({ projectId: 'p', batchId: active.batchId, action: 'cancel' });
    assert.equal(cancelling.active, 1);
    assert.match(cancelling.execution.message, /取消收尾中/u);
  });
  const final = (await revisions.listDerivationBatches({ projectId: 'p' })).batches.find((item) => item.batchId === active.batchId);
  assert.equal(final.completed, 1);
  assert.match(final.items[0].message, /图片已生成/u);
});

test('derivation intent counts waiting items and keeps all completed images through pause, restart and cancellation', async (t) => {
  const f = await prepareStyleFixture(t);
  const styles = (await f.gallery.listStyles({ projectId: 'p' })).styles;
  const missing = styles.find((style) => style.name === '礼服');
  const request = { projectId: 'p', requestId: 'a'.repeat(32), instruction: '换成同款制服', items: [
    { source: { imageId: f.imageId }, target: target('制服') },
    { source: { galleryStyleId: missing.galleryStyleId }, target: target('制服二') }
  ] };
  const batch = await f.revisions().createDerivationBatch(request);
  assert.equal(batch.total, 2);
  assert.equal(batch.queued, 1, JSON.stringify(batch));
  assert.equal(batch.waiting_reference, 1);
  assert.match(batch.items[1].message, /小明.*礼服/u);
  assert.equal((await readImageRevisionQueue(f.root)).items.length, 1);
  const frozen = (await readImageRevisionQueue(f.root)).items[0];
  const before = structuredClone(frozen);
  await f.revisions().controlDerivationBatch({ projectId: 'p', batchId: batch.batchId, action: 'pause' });
  await assert.rejects(claimImageRevisionJob({ paths: getImageRevisionPaths(f.root), selected: { item: frozen, prior: null } }), { code: 'DERIVATION_BATCH_STOPPED' });
  assert.equal((await f.revisions().listDerivationBatches({ projectId: 'p' })).batches[0].status, 'paused');
  await f.revisions().controlDerivationBatch({ projectId: 'p', batchId: batch.batchId, action: 'resume' });
  await complete(f, frozen, png);
  const cancelled = await f.revisions().controlDerivationBatch({ projectId: 'p', batchId: batch.batchId, action: 'cancel' });
  assert.equal(cancelled.completed, 1);
  assert.equal(cancelled.cancelled, 1);
  assert.equal(cancelled.total, 2);
  const replay = await f.revisions().createDerivationBatch(request);
  assert.equal(replay.status, 'cancelled');
  assert.deepEqual((await readImageRevisionQueue(f.root)).items[0], before);
  await assert.rejects(f.revisions().controlDerivationBatch({ projectId: 'p', batchId: batch.batchId, action: 'resume' }), { code: 'DERIVATION_BATCH_CANCELLED' });
  await f.unchanged();
});

test('reference arrival resumes the same durable intent once and freezes each selected version', async (t) => {
  const f = await prepareStyleFixture(t);
  const source = (await f.gallery.listStyles({ projectId: 'p' })).styles.find((style) => style.name === '礼服');
  const request = { projectId: 'p', requestId: 'b'.repeat(32), instruction: '补充细节图', items: [{ source: { galleryStyleId: source.galleryStyleId } }] };
  const waiting = await f.revisions().createDerivationBatch(request);
  assert.equal(waiting.waiting_reference, 1);
  const incoming = await f.revisions().createDerivation({ projectId: 'p', imageIds: [f.imageId], instruction: '礼服', requestId: 'c'.repeat(32),
    target: { kind: 'existing', galleryStyleId: source.galleryStyleId, identityInstruction: '保持小明身份' } });
  await complete(f, incoming);
  const statuses = await Promise.all([f.revisions().listDerivationBatches({ projectId: 'p' }), f.revisions().listDerivationBatches({ projectId: 'p' })]);
  assert.equal(statuses[0].batches[0].batchId, waiting.batchId);
  assert.equal(statuses[0].batches[0].queued, 1, JSON.stringify(statuses[0]));
  const store = await readDerivationBatches(f.root);
  const frozen = store.batches[0].items[0].frozen;
  assert.equal(frozen.sourceReference.imageId, incoming.imageIds[0]);
  assert.equal((await readImageRevisionQueue(f.root)).items.filter((item) => item.batchId === frozen.batchId).length, 1);
  await assert.rejects(f.revisions().createDerivationBatch({ ...request, instruction: '不同要求' }), { code: 'DERIVATION_REQUEST_CONFLICT' });
  await complete(f, frozen);
  assert.equal((await f.revisions().listDerivationBatches({ projectId: 'p' })).batches[0].status, 'completed');
});

const tenPeople = async (t) => {
  const f = await fixture(t);
  const assets = Array.from({ length: 10 }, (_, index) => ({ assetId: `CHAR-${String(index + 1).padStart(3, '0')}-EP1`,
    category: 'characters', assetName: `${index ? `人物${index + 1}` : '小明'}（常服）`, productionNotes: `人物 ${index + 1} 的独立身份`, scriptSetting: '原文', appearanceCount: 1, sourceOrder: index + 1 }));
  await writeCurrentFormalAssets(f.root, { expectedSha256: null, operationId: 'fixture-ten', assets });
  await writeFile(join(f.root, 'cache/screenplay/asset-identity-usage.json'), JSON.stringify({ version: 1,
    assets: assets.map((asset, index) => ({ ...asset, internalEntityId: `person-${index}`, internalAssetId: `look-${index}`,
      entityName: index ? `人物${index + 1}` : '小明', isDefault: true, decision: 'new', reason: '明确基础外观' })) }));
  const add = async (index, suffix = '') => {
    const asset = assets[index];
    const sourcePath = `输出/资产图/角色/${asset.assetId}${suffix}.png`;
    await put(f.root, sourcePath, index % 2 ? revisedPng : png);
    const imageId = `img-${hash(`${asset.assetId}${suffix}`)}`;
    await f.gallery.registerReceipt({ projectId: 'p', receipt: { imageId, assetId: asset.assetId,
      assetKey: `characters:${asset.assetId}`, assetName: asset.assetName, assetType: 'characters', sourcePath,
      backend: 'builtin', prompt: asset.productionNotes, promptSource: 'exact', inputFingerprint: hash(`task-${asset.assetId}${suffix}`) } });
    return imageId;
  };
  for (let index = 1; index < 8; index++) await add(index);
  return { ...f, add };
};

test('ten independent people share one real execution batch: eight finish, two wait, source arrival appends once', async (t) => {
  const f = await tenPeople(t);
  const styles = (await f.gallery.listStyles({ projectId: 'p' })).styles;
  assert.equal(styles.length, 10);
  const request = { projectId: 'p', requestId: 'd'.repeat(32), instruction: '换为相同制服，保留各自身份',
    items: styles.map((style) => ({ source: style.currentImageId ? { imageId: style.currentImageId } : { galleryStyleId: style.galleryStyleId }, target: target('制服') })) };
  const batch = await f.revisions().createDerivationBatch(request);
  assert.equal(batch.total, 10); assert.equal(batch.queued, 8); assert.equal(batch.waiting_reference, 2);
  const initial = (await readImageRevisionQueue(f.root)).items;
  assert.equal(new Set(initial.map((item) => item.batchId)).size, 1);
  assert.equal(initial[0].batchId, batch.batchId);
  assert.equal(new Set(initial.map((item) => item.sourceReference.imageId)).size, 8);
  assert.equal(new Set(initial.map((item) => item.imageOwner.galleryStyleId)).size, 8);
  assert.equal(new Set(initial.map((item) => item.targetSnapshot.entityId)).size, 8);
  const supervisor = createGalleryRevisionSupervisor({ resolveProjectRoot: async () => f.root,
    scanProjects: async () => [{ rootPath: f.root, metadata: { projectId: 'p' } }], productionCoordinatorEnabled: true,
    reconcileDerivationBatches: (input) => f.revisions().reconcileDerivationBatches(input) });
  const actions = await supervisor.listPendingActions({ consumer: 'app-server-sidecar' });
  assert.equal(actions.length, 1);
  const port = createGalleryImagegenLanePort({ lane: 'gallery-derivation', galleryRevisionSupervisor: supervisor,
    resolveProjectRecord: async () => ({ rootPath: f.root, identity: initial[0].projectRootIdentity, metadata: { projectId: 'p' } }) });
  assert.equal((await port.beginExecution(actions[0])).workerCount, 4);
  for (let index = 0; index < 8; index++) await complete(f, batch);
  const waiting = (await f.revisions().listDerivationBatches({ projectId: 'p' })).batches[0];
  assert.equal(waiting.completed, 8); assert.equal(waiting.total, 10); assert.equal(waiting.waiting_reference, 2);
  assert.equal((await supervisor.getBatch({ projectId: 'p', batchId: batch.batchId })).pending, 0);
  await f.add(8); await f.add(9);
  await Promise.all([f.revisions().reconcileDerivationBatches({ projectId: 'p' }), f.revisions().reconcileDerivationBatches({ projectId: 'p' })]);
  const all = (await readImageRevisionQueue(f.root)).items;
  assert.equal(all.length, 10);
  assert.deepEqual(all.slice(0, 8), initial);
  assert.equal((await supervisor.getBatch({ projectId: 'p', batchId: batch.batchId })).total, 10);
  const resumedActions = await supervisor.listPendingActions({ consumer: 'app-server-sidecar' });
  assert.equal(resumedActions.length, 1, JSON.stringify(await supervisor.getBatch({ projectId: 'p', batchId: batch.batchId })));
  assert.equal(resumedActions[0].batchId, batch.batchId);
  assert.equal((await port.beginExecution(resumedActions[0])).workerCount, 2);
  await complete(f, batch); await complete(f, batch);
  const final = (await f.revisions().listDerivationBatches({ projectId: 'p' })).batches[0];
  assert.equal(final.status, 'completed'); assert.equal(final.completed, 10);
  const catalog = (await f.gallery.listStyles({ projectId: 'p' })).styles;
  for (const item of all) assert.equal(catalog.find((style) => style.galleryStyleId === item.imageOwner.galleryStyleId).currentImageId, item.imageId);
});

test('pause survives source arrival and restart; cancellation releases unclaimed reference protection', async (t) => {
  const f = await prepareStyleFixture(t);
  const source = (await f.gallery.listStyles({ projectId: 'p' })).styles.find((style) => style.name === '礼服');
  const waiting = await f.revisions().createDerivationBatch({ projectId: 'p', requestId: 'e'.repeat(32), instruction: '细节图', items: [{ source: { galleryStyleId: source.galleryStyleId } }] });
  await f.revisions().controlDerivationBatch({ projectId: 'p', batchId: waiting.batchId, action: 'pause' });
  const incoming = await f.revisions().createDerivation({ projectId: 'p', imageIds: [f.imageId], instruction: '礼服', requestId: 'f'.repeat(32), target: { kind: 'existing', galleryStyleId: source.galleryStyleId, identityInstruction: '保持身份' } });
  await complete(f, incoming);
  await f.revisions().listDerivationBatches({ projectId: 'p' });
  assert.equal((await readDerivationBatches(f.root)).batches[0].items[0].selectedImageId, null);
  const resumed = await f.revisions().controlDerivationBatch({ projectId: 'p', batchId: waiting.batchId, action: 'resume' });
  assert.equal(resumed.queued, 1);
  await assert.rejects(f.gallery.deleteImages({ projectId: 'p', imageId: incoming.imageIds[0], scope: 'asset' }), { code: 'GALLERY_IMAGE_IN_USE' });
  await f.revisions().controlDerivationBatch({ projectId: 'p', batchId: waiting.batchId, action: 'cancel' });
  await f.gallery.deleteImages({ projectId: 'p', imageId: incoming.imageIds[0], scope: 'asset' });
  assert.equal((await f.revisions().listDerivationBatches({ projectId: 'p' })).batches[0].status, 'cancelled');
});

test('persisted demand corruption cannot alter instructions or an explicitly selected version', async (t) => {
  const f = await prepareStyleFixture(t);
  await f.revisions().createDerivationBatch({ projectId: 'p', requestId: '1'.repeat(32), instruction: '细节图', items: [{ source: { imageId: f.imageId } }] });
  const store = await readDerivationBatches(f.root);
  const changed = structuredClone(store);
  changed.batches[0].request.instruction = '篡改要求';
  assert.throws(() => validateDerivationBatchStore(changed), /指纹/u);
  const source = structuredClone(store);
  source.batches[0].items[0].selectedImageId = `img-${'0'.repeat(64)}`;
  assert.throws(() => validateDerivationBatchStore(source), /版本已变化/u);
});

test('submission crashes retain historical supplementary versions and parameters across restart and retry', async (t) => {
  const f = await prepareStyleFixture(t);
  const product = await f.revisions().createDerivation({ projectId: 'p', imageIds: [f.imageId], instruction: '三视图', requestId: '2'.repeat(32) });
  await complete(f, product);
  const repair = await f.revisions().createDerivedGroupRevision({ projectId: 'p', groupId: product.targets[0].groupId,
    imageId: product.imageIds[0], instruction: '修正照明', requestId: '3'.repeat(32) });
  await complete(f, repair, revisedPng);
  await f.gallery.setCurrent({ projectId: 'p', imageId: repair.imageIds[0], operationId: '4'.repeat(32) });
  const broken = service(f, { derivationSubmitItem: async () => { throw new Error('断线：尚未入队'); } });
  const batch = await broken.createDerivationBatch({ projectId: 'p', requestId: '5'.repeat(32), instruction: '保留旧版姿态',
    parameters: { aspectRatio: '16:9' }, items: [{ source: { imageId: product.imageIds[0] } }] });
  assert.equal(batch.failed, 1); assert.equal(batch.canRetry, true); assert.equal(batch.canCancel, true);
  const frozen = (await readDerivationBatches(f.root)).batches[0].items[0].frozen;
  assert.equal(frozen.sourceReference.imageId, product.imageIds[0]);
  assert.equal(frozen.parameters.aspectRatio, '16:9');
  assert.equal((await readImageRevisionQueue(f.root)).items.some((item) => item.batchId === batch.batchId), false);
  const resumed = await service(f).controlDerivationBatch({ projectId: 'p', batchId: batch.batchId, action: 'retry' });
  assert.equal(resumed.queued, 1);
  assert.deepEqual((await readImageRevisionQueue(f.root)).items.find((item) => item.batchId === batch.batchId), frozen);
  await complete(f, batch);
  assert.equal((await service(f).listDerivationBatches({ projectId: 'p' })).batches[0].completed, 1);

  const lostResponse = service(f, { derivationSubmitItem: async (input) => {
    await submitFrozenDerivationItem(input); throw new Error('断线：入队回执丢失');
  } });
  const other = await lostResponse.createDerivationBatch({ projectId: 'p', requestId: '6'.repeat(32), instruction: '细节图', items: [{ source: { imageId: f.imageId } }] });
  assert.equal((await service(f).listDerivationBatches({ projectId: 'p' })).batches[0].queued, 1);
  assert.equal((await readImageRevisionQueue(f.root)).items.filter((item) => item.batchId === other.batchId).length, 1);
});

test('pause fences submission and pooled claims; cancellation permits in-flight completion only', async (t) => {
  const f = await prepareStyleFixture(t);
  const interrupted = service(f, { derivationSubmitItem: async (input) => {
    await service(f).controlDerivationBatch({ projectId: 'p', batchId: input.batchId, action: 'pause' });
    return submitFrozenDerivationItem(input);
  } });
  const batch = await interrupted.createDerivationBatch({ projectId: 'p', requestId: '7'.repeat(32), instruction: '细节图', items: [{ source: { imageId: f.imageId } }] });
  assert.equal(batch.status, 'paused');
  assert.equal(batch.queued, 1); assert.equal(batch.waiting_reference, 0);
  assert.equal((await readImageRevisionQueue(f.root)).items.length, 0);
  const capability = createPooledImageRevisionCoordinatorCapability();
  assert.deepEqual(await capability.claimNext({ root: f.root, batchId: batch.batchId }), { done: true, stopped: true });
  await service(f).controlDerivationBatch({ projectId: 'p', batchId: batch.batchId, action: 'resume' });
  const supervisor = createGalleryRevisionSupervisor({ resolveProjectRoot: async () => f.root,
    productionCoordinatorEnabled: true,
    scanProjects: async () => [{ rootPath: f.root, metadata: { projectId: 'p' } }] });
  await service(f).controlDerivationBatch({ projectId: 'p', batchId: batch.batchId, action: 'pause' });
  assert.equal((await supervisor.listPendingActions({ consumer: 'app-server-sidecar' })).length, 0);
  await assert.rejects(supervisor.beginManagedDispatch({ projectId: 'p', batchId: batch.batchId }));
  await service(f).controlDerivationBatch({ projectId: 'p', batchId: batch.batchId, action: 'resume' });
  await complete(f, batch, png, undefined, async () => {
    const cancelled = await service(f).controlDerivationBatch({ projectId: 'p', batchId: batch.batchId, action: 'cancel' });
    assert.equal(cancelled.status, 'cancelling'); assert.equal(cancelled.active, 1);
    await assert.rejects(f.gallery.deleteImages({ projectId: 'p', imageId: f.imageId, scope: 'asset' }), { code: 'GALLERY_IMAGE_IN_USE' });
    assert.deepEqual(await capability.claimNext({ root: f.root, batchId: batch.batchId }), { done: true, stopped: true });
  });
  const result = (await service(f).listDerivationBatches({ projectId: 'p' })).batches[0];
  assert.equal(result.completed, 1); assert.equal(result.cancelled, 0); assert.equal(result.status, 'cancelled');
});

test('public demand status exposes dispatch exhaustion and redispatch retries immutable queued inputs', async (t) => {
  const f = await prepareStyleFixture(t);
  let time = Date.now();
  const supervisor = createGalleryRevisionSupervisor({ resolveProjectRoot: async () => f.root,
    productionCoordinatorEnabled: true,
    scanProjects: async () => [{ rootPath: f.root, metadata: { projectId: 'p' } }],
    now: () => new Date(time), dispatchLeaseMs: 1000, maxDispatchAttempts: 1 });
  const revisions = service(f, { supervisor });
  const batch = await revisions.createDerivationBatch({ projectId: 'p', requestId: '8'.repeat(32), instruction: '细节图', items: [{ source: { imageId: f.imageId } }] });
  const before = await readImageRevisionQueue(f.root);
  assert.equal((await supervisor.listBatches({ projectId: 'p' })).batches.length, 1);
  assert.equal((await revisions.listBatchStatuses({ projectId: 'p' })).batches.length, 0);
  await supervisor.beginManagedDispatch({ projectId: 'p', batchId: batch.batchId });
  time += 1100;
  const failed = (await revisions.listDerivationBatches({ projectId: 'p' })).batches[0];
  assert.equal(failed.failed, 1); assert.equal(failed.canRetry, true); assert.equal(failed.canCancel, true);
  assert.ok(failed.execution.message);
  const retried = await revisions.controlDerivationBatch({ projectId: 'p', batchId: batch.batchId, action: 'retry' });
  assert.equal(retried.queued, 1); assert.equal(retried.failed, 0);
  assert.deepEqual(await readImageRevisionQueue(f.root), before);
  assert.equal((await supervisor.getBatch({ projectId: 'p', batchId: batch.batchId })).dispatchAttempts, 0);
});

test('a failed unsubmitted demand can be abandoned and releases its selected reference', async (t) => {
  const f = await prepareStyleFixture(t);
  const batch = await service(f, { derivationSubmitItem: async () => { throw new Error('提交失败'); } })
    .createDerivationBatch({ projectId: 'p', requestId: 'a'.repeat(32), instruction: '细节图', items: [{ source: { imageId: f.imageId } }] });
  assert.equal(batch.canCancel, true);
  await assert.rejects(f.gallery.deleteImages({ projectId: 'p', imageId: f.imageId, scope: 'asset' }), { code: 'GALLERY_IMAGE_IN_USE' });
  await service(f).controlDerivationBatch({ projectId: 'p', batchId: batch.batchId, action: 'cancel' });
  await f.gallery.deleteImages({ projectId: 'p', imageId: f.imageId, scope: 'asset' });
});

test('public adapter and API persist all demand items and safely replay a lost HTTP response', async (t) => {
  const f = await prepareStyleFixture(t);
  const handler = createGalleryApiRouteHandler(http);
  let loseResponse = true;
  const adapter = new GalleryAdapter({ fetchImpl: async (url, init) => {
    const request = Object.assign(Readable.from(init.body ? [Buffer.from(init.body)] : []), { method: init.method, url, headers: { 'content-type': 'application/json' } });
    let status, body;
    try {
      await handler(request, { writeHead: (value) => { status = value; }, end: (value) => { body = value; } }, url,
        { galleryService: f.gallery, galleryRevisionService: f.revisions() });
    } catch (error) { status = error.status ?? 500; body = JSON.stringify({ ok: false, error: { code: error.code, message: error.message } }); }
    if (loseResponse && init.method === 'POST') { loseResponse = false; throw new TypeError('network lost'); }
    return { ok: status >= 200 && status < 300, status, json: async () => JSON.parse(body) };
  } });
  const missing = (await adapter.listStyles({ projectId: 'p' })).styles.find((style) => style.name === '礼服');
  const input = { projectId: 'p', requestId: '9'.repeat(32), instruction: '同款制服', items: [
    { source: { imageId: f.imageId } }, { source: { galleryStyleId: missing.galleryStyleId } }
  ] };
  const batch = await adapter.createDerivationBatch(input);
  assert.equal(batch.total, 2); assert.equal(batch.queued, 1); assert.equal(batch.waiting_reference, 1);
  assert.equal((await readDerivationBatches(f.root)).batches.length, 1);
  assert.equal((await readImageRevisionQueue(f.root)).items.length, 1);
  for (const [action, state] of [['pause', 'paused'], ['resume', 'running'], ['cancel', 'cancelled']]) {
    assert.equal((await adapter.controlDerivationBatch({ projectId: 'p', batchId: batch.batchId, action })).state, state);
  }
  assert.equal((await adapter.listDerivationBatches({ projectId: 'p' })).batches[0].status, 'cancelled');
  await assert.rejects(adapter.controlDerivationBatch({ projectId: 'p', batchId: batch.batchId, action: 'resume' }), { code: 'DERIVATION_BATCH_CANCELLED' });
  await assert.rejects(adapter.createDerivationBatch({ ...input, instruction: '另一要求' }), { code: 'DERIVATION_REQUEST_CONFLICT' });
});

test('the production lane retries a managed demand without changing its frozen request and settles after cancellation', async (t) => {
  const f = await prepareStyleFixture(t);
  const batch = await f.revisions().createDerivationBatch({ projectId: 'p', requestId: 'b'.repeat(32), instruction: '制服细节',
    parameters: { aspectRatio: '3:2' }, items: [{ source: { imageId: f.imageId }, target: target('制服') }] });
  const item = (await readImageRevisionQueue(f.root)).items[0];
  const supervisor = createGalleryRevisionSupervisor({ resolveProjectRoot: async () => f.root, productionCoordinatorEnabled: true });
  const port = createGalleryImagegenLanePort({ lane: 'gallery-derivation', galleryRevisionSupervisor: supervisor,
    resolveProjectRecord: async () => ({ rootPath: f.root, identity: item.projectRootIdentity, metadata: { projectId: 'p' } }) });
  const execution = await port.beginExecution({ projectId: 'p', batchId: batch.batchId });
  const fence = () => ({ projectId: 'p', lane: execution.lane, executionId: execution.executionId, slot: 1,
    claimId: randomUUID(), nonce: randomUUID(), fenceEpoch: 0, runtimeGeneration: 'b'.repeat(32) });
  const firstFence = fence();
  const first = await port.claimNext({ execution, slot: 1, claimFence: firstFence });
  assert.equal(first.queueItemKey, item.imageId);
  await port.settleFailed({ execution, slot: 1, claimFence: firstFence, errorCode: 'SERVICE_BUSY' });
  const retryFence = fence();
  const retry = await port.claimNext({ execution, slot: 1, claimFence: retryFence });
  assert.equal(retry.queueItemKey, item.imageId);
  assert.deepEqual((await readImageRevisionQueue(f.root)).items[0], item);
  const cancelled = await f.revisions().controlDerivationBatch({ projectId: 'p', batchId: batch.batchId, action: 'cancel' });
  assert.equal(cancelled.active, 1);
  assert.equal((await port.claimNext({ execution, slot: 2, claimFence: { ...fence(), slot: 2 } })).done, true);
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
  await port.settleCompleted({ execution, slot: 1, claimFence: retryFence, generatedPath, pngSha256: hash(revisedPng),
    generatedImageRoot, sessionRoots: [sessionRoot], withProjectIntegrityClear: (operation) => operation({ test: true }) });
  await f.gallery.reconcile({ projectId: 'p' });
  const result = (await f.revisions().listDerivationBatches({ projectId: 'p' })).batches[0];
  assert.equal(result.completed, 1); assert.equal(result.cancelled, 0);
  const style = (await f.gallery.listStyles({ projectId: 'p' })).styles.find(entry => entry.galleryStyleId === item.imageOwner.galleryStyleId);
  assert.equal(style.currentImageId, item.imageId);
});
