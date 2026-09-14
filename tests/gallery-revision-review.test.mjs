import assert from 'node:assert/strict';
import test from 'node:test';
import { createGalleryService } from '../src/server/gallery-service.mjs';
import { fixture, complete, revisedPng } from './support/gallery-product-fixture.mjs';

const repair = async (f, source, request) => {
  const batch = await f.revisions().createBatch({ projectId: 'p', imageIds: [source], instruction: '修正衣领', requestId: request.repeat(32) });
  await complete(f, batch, revisedPng);
  return batch.imageIds[0];
};

test('review history adopts each group independently; single deletion and purge preserve descendants and stable numbering', async (t) => {
  const f = await fixture(t);
  const first = await repair(f, f.imageId, '1');
  const second = await repair(f, first, '2');
  const before = await f.gallery.listRevisionHistory({ projectId: 'p' });
  assert.equal(before.items.find((item) => item.imageId === first).revisionNumber, 1);
  assert.equal(before.items.find((item) => item.imageId === second).revisionNumber, 2);
  const deletion = await f.gallery.deleteImages({ projectId: 'p', imageId: first, scope: 'single' });
  assert.deepEqual(deletion.imageIds, [first]);
  assert.equal(deletion.descendantCount, 0);
  let history = await f.gallery.listRevisionHistory({ projectId: 'p' });
  assert.equal(history.items.some((item) => item.imageId === first), false);
  assert.equal(history.items.find((item) => item.imageId === second).parentDeleted, true);
  assert.equal(history.items.find((item) => item.imageId === second).lineageStatus, 'ok');
  await f.gallery.permanentlyDeleteTrash({ projectId: 'p', deletionId: deletion.deletionId });
  const restarted = createGalleryService({ resolveProjectRoot: async () => f.root });
  history = await restarted.listRevisionHistory({ projectId: 'p' });
  assert.equal(history.items.find((item) => item.imageId === second).revisionNumber, 2);
  await restarted.readImage({ projectId: 'p', imageId: second });
  await restarted.setCurrent({ projectId: 'p', imageId: second, operationId: '3'.repeat(32) });
  assert.equal((await restarted.listRevisionHistory({ projectId: 'p' })).items.some((item) => item.imageId === second), false);
  const third = await repair(f, second, '4');
  assert.equal((await f.gallery.listRevisionHistory({ projectId: 'p' })).items.find((item) => item.imageId === third).revisionNumber, 3);

  const product = await f.revisions().createDerivation({ projectId: 'p', imageIds: [second], presetId: 'character-turnaround', requestId: '5'.repeat(32) });
  await complete(f, product);
  const productRepair = await repair(f, product.imageIds[0], '6');
  await f.gallery.setCurrent({ projectId: 'p', imageId: productRepair, operationId: '7'.repeat(32) });
  const groups = await f.gallery.listImageGroups({ projectId: 'p', assetId: 'CHAR-001-EP1' });
  assert.equal(groups.groups.find((group) => group.purpose === 'primary').currentVersionId, second);
  assert.equal(groups.groups.find((group) => group.groupId === product.targets[0].groupId).currentVersionId, productRepair);
  assert.equal((await f.gallery.listRevisionHistory({ projectId: 'p' })).items.some((item) => item.imageId === productRepair), false);
});

test('single deletion retains active-source guard and restoring a deleted parent preserves assigned labels', async (t) => {
  const f = await fixture(t);
  const first = await repair(f, f.imageId, '8');
  const batch = await f.revisions().createBatch({ projectId: 'p', imageIds: [first], instruction: '再修衣领', requestId: '9'.repeat(32) });
  await assert.rejects(f.gallery.deleteImages({ projectId: 'p', imageId: first, scope: 'single' }), { code: 'GALLERY_IMAGE_IN_USE' });
  await complete(f, batch);
  const deletion = await f.gallery.deleteImages({ projectId: 'p', imageId: first, scope: 'single' });
  await f.gallery.restoreTrash({ projectId: 'p', deletionId: deletion.deletionId });
  const history = await f.gallery.listRevisionHistory({ projectId: 'p', limit: 1 });
  assert.ok(history.page.nextOffset);
  const all = await f.gallery.listRevisionHistory({ projectId: 'p' });
  assert.equal(all.items.find((item) => item.imageId === first).revisionNumber, 1);
  assert.equal(all.items.find((item) => item.imageId === batch.imageIds[0]).parentDeleted, false);
});
