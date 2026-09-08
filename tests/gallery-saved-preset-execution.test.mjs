import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareStyleFixture } from './support/gallery-style-fixture.mjs';
import { complete, revisedPng } from './support/gallery-product-fixture.mjs';
import { createGalleryRevisionService } from '../src/server/gallery-revision-service.mjs';
import { readImageRevisionQueue } from '../engine/scripts/lib/image-revision/queue-store.mjs';
import { readDerivationBatches } from '../engine/scripts/lib/image-revision/derivation-batch-store.mjs';
import { DEFAULT_TURNAROUND_TEMPLATE } from '../src/shared/derivation-preset-contract.mjs';

const setup = async (t) => {
  const f = await prepareStyleFixture(t);
  let presets = [{ ...DEFAULT_TURNAROUND_TEMPLATE }, { id: 'close-up', version: 1, title: '服装细节', instruction: '以主图为准生成衣领细节', outputPurpose: '衣领细节', aspectRatio: '4:3' }];
  const service = () => createGalleryRevisionService({ galleryService: f.gallery, resolveProjectRoot: async () => f.root,
    materializeProjectRuntime: async () => {}, readPresetState: async () => ({ activePresetId: 'suite-a', presets: [{ id: 'suite-a', derivationPresets: presets }] }) });
  const create = (letter, presetId = 'character-turnaround', imageId = f.imageId) => service().createDerivationBatch({ projectId: 'p', requestId: letter.repeat(32), presetId, items: [{ source: { imageId } }] });
  return { ...f, service, create, change: (next) => { presets = next; } };
};

test('saved presets freeze main-image requests and repeat into the same independent supplement history', async (t) => {
  const f = await setup(t);
  const first = await f.create('a');
  const original = (await readImageRevisionQueue(f.root)).items[0];
  assert.equal(original.sourceReference.imageId, f.imageId);
  assert.equal(original.presetSnapshot.instruction, DEFAULT_TURNAROUND_TEMPLATE.instruction);
  assert.equal(original.imageOwner.purpose, 'supplementary');
  const styleBefore = (await f.gallery.listStyles({ projectId: 'p' })).styles;
  f.change([]);
  assert.equal((await f.create('a')).batchId, first.batchId);
  await f.service().reconcileDerivationBatches({ projectId: 'p' });
  assert.deepEqual((await readImageRevisionQueue(f.root)).items[0], original);
  await complete(f, first);
  await f.gallery.reconcile({ projectId: 'p' });
  const firstCatalog = (await f.gallery.listStyles({ projectId: 'p' })).styles;
  assert.equal(firstCatalog.length, styleBefore.length);
  assert.equal(firstCatalog.find((s) => s.galleryStyleId === original.imageOwner.galleryStyleId).currentImageId, f.imageId);
  const repair = await f.service().createBatch({ projectId: 'p', imageIds: [f.imageId], instruction: '调整衣领', requestId: 'b'.repeat(32) });
  await complete(f, repair, revisedPng);
  await f.gallery.setCurrent({ projectId: 'p', imageId: repair.imageIds[0], operationId: 'c'.repeat(32) });
  f.change([{ ...DEFAULT_TURNAROUND_TEMPLATE, version: 2, instruction: '新版三视图要求' }]);
  await assert.rejects(f.create('d'), { code: 'DERIVATION_CURRENT_MAIN_REQUIRED' });
  const second = await f.create('e', 'character-turnaround', repair.imageIds[0]);
  const tasks = (await readImageRevisionQueue(f.root)).items;
  const next = tasks.find((i) => i.batchId === second.batchId);
  assert.equal(next.imageOwner.productId, original.imageOwner.productId);
  assert.equal(next.sourceReference.imageId, repair.imageIds[0]);
  assert.equal(next.revisionInstruction, '新版三视图要求');
  await complete(f, second, revisedPng);
  const group = await f.gallery.getImageGroup({ projectId: 'p', groupId: original.imageOwner.productId });
  assert.equal(1 + group.historyVersions.length, 2);
  const supplementRepair = await f.service().createDerivedGroupRevision({ projectId: 'p', groupId: original.imageOwner.productId, imageId: next.imageId, instruction: '修正背面细节', requestId: '4'.repeat(32) });
  await complete(f, supplementRepair);
  const repaired = (await readImageRevisionQueue(f.root)).items.find((i) => i.batchId === supplementRepair.batchId);
  assert.deepEqual(repaired.presetSnapshot, next.presetSnapshot);
  assert.equal(repaired.imageOwner.productId, original.imageOwner.productId);
  await f.gallery.setCurrent({ projectId: 'p', imageId: repaired.imageId, operationId: '5'.repeat(32) });
  assert.equal((await f.gallery.getStyle({ projectId: 'p', galleryStyleId: next.imageOwner.galleryStyleId })).currentImageId, repair.imageIds[0]);
  assert.equal((await readDerivationBatches(f.root)).batches.length, 2);
  await f.unchanged();
});

test('custom presets use their saved purpose and frame, reject alternate source/target/write paths', async (t) => {
  const f = await setup(t);
  const batch = await f.create('f', 'close-up');
  const task = (await readImageRevisionQueue(f.root)).items[0];
  assert.equal(task.parameters.aspectRatio, '4:3');
  assert.equal(task.presetSnapshot.outputPurpose, '衣领细节');
  await complete(f, batch);
  const styles = (await f.gallery.listStyles({ projectId: 'p' })).styles;
  const version = styles.flatMap((s) => s.images).find((i) => i.imageId === task.imageId);
  assert.equal(version.derivation.presetTitle, '衣领细节');
  for (const extra of [{ instruction: '自由要求' }, { target: { kind: 'free', name: '任意资产' } }, { parameters: { aspectRatio: '1:1' } }]) {
    await assert.rejects(f.service().createDerivation({ projectId: 'p', imageIds: [f.imageId], presetId: 'close-up', requestId: '1'.repeat(32), ...extra }), { code: 'SAVED_PRESET_REQUIRED' });
  }
  await assert.rejects(f.create('2', 'close-up', task.imageId), { code: 'DERIVATION_CURRENT_MAIN_REQUIRED' });
  await assert.rejects(f.service().createDerivationBatch({ projectId: 'p', presetId: 'close-up', requestId: '3'.repeat(32), items: [{ source: { galleryStyleId: styles[0].galleryStyleId } }] }), { code: 'SAVED_PRESET_REQUIRED' });
  await f.unchanged();
});




test('production recovery rejects an unfrozen legacy target once while retaining frozen historical work', async (t) => {
  const f = await prepareStyleFixture(t);
  const styles = (await f.gallery.listStyles({ projectId: 'p' })).styles;
  const missing = styles.find((s) => s.name === '礼服');
  const historical = await f.revisions().createDerivationBatch({ projectId: 'p', requestId: '9'.repeat(32), instruction: '旧制服要求',
    items: [{ source: { imageId: f.imageId }, target: { kind: 'free', name: '旧校服', description: '旧外观', identityInstruction: '保持身份' } },
      { source: { galleryStyleId: missing.galleryStyleId }, target: { kind: 'free', name: '不能再登记', description: '旧外观', identityInstruction: '保持身份' } }] });
  const production = () => createGalleryRevisionService({ galleryService: f.gallery, resolveProjectRoot: async () => f.root, materializeProjectRuntime: async () => {} });
  const oldIncoming = await f.revisions().createDerivation({ projectId: 'p', imageIds: [f.imageId], requestId: '8'.repeat(32), instruction: '礼服旧冻结',
    target: { kind: 'existing', galleryStyleId: missing.galleryStyleId, identityInstruction: '保持身份' } });
  await complete(f, historical);
  await complete(f, oldIncoming);
  const status = (await production().listDerivationBatches({ projectId: 'p' })).batches[0];
  assert.equal(status.completed, 1); assert.equal(status.failed, 1);
  assert.match(status.items[1].message, /尚未冻结.*停止创建/);
  const durable = await readDerivationBatches(f.root);
  await production().reconcileDerivationBatches({ projectId: 'p' });
  assert.deepEqual(await readDerivationBatches(f.root), durable);
  assert.ok(!(await f.gallery.listStyles({ projectId: 'p' })).styles.some((s) => s.name === '不能再登记'));
  await f.unchanged();
});

