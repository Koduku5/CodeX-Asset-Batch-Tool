import assert from 'node:assert/strict';
import test from 'node:test';
import { galleryProgressBatches, galleryLaneProgress } from '../src/ui/features/gallery/gallery-task-progress-model.ts';

const runtime = (patch = {}) => ({ batchId: 'd', lane: 'gallery-derivation', updatedAt: '2026-09-08T01:00:00Z', runtimeStatus: 'worker_active',
  total: 2, active: 1, pending: 0, completed: 1, failed: 0, ...patch });
const demand = (patch = {}) => ({ batchId: 'd', updatedAt: '2026-09-08T01:00:00Z', state: 'running', status: 'active', total: 4, active: 1, queued: 0,
  waiting_reference: 2, completed: 1, failed: 0, cancelled: 0, ...patch });
test('a durable derivation demand replaces its dispatched subset once, retaining waiting references and capacity metadata', () => {
  const source = [runtime()]; const demands = [demand()];
  const projected = galleryProgressBatches(source, demands);
  assert.equal(projected.length, 1);
  assert.equal(projected[0].runtime, source[0]);
  const progress = galleryLaneProgress(projected, 'gallery-derivation');
  assert.equal(progress.total, 4); assert.equal(progress.waitingReference, 2); assert.equal(progress.percentage, 25);
  assert.equal(progress.active, 1); assert.equal(progress.completed, 1);
  assert.equal(source[0].total, 2); assert.equal(demands[0].total, 4);
});
test('simultaneous lanes stay independent and legacy runtime-only derivations remain visible', () => {
  const all = galleryProgressBatches([runtime(), runtime({ batchId: 'r', lane: 'gallery-revision', total: 3, failed: 1 })], []);
  assert.equal(galleryLaneProgress(all, 'gallery-derivation').total, 2);
  assert.equal(galleryLaneProgress(all, 'gallery-revision').total, 3);
  assert.equal(galleryLaneProgress(all, 'gallery-revision').failed, 1);
});
test('execution capacity or integrity blockers remain visible alongside waiting references without replacing a pause', () => {
  const blocked = galleryProgressBatches([runtime({runtimeStatus: 'integrity_blocked'})], [demand()]);
  assert.equal(blocked[0].status, 'integrity_blocked');
  assert.equal(blocked[0].waitingReference, 2);
  const paused = galleryProgressBatches([runtime({runtimeStatus: 'awaiting_capacity'})], [demand({state:'paused', status:'paused'})]);
  assert.equal(paused[0].status, 'paused');
});
test('empty, waiting, paused, partially failed and cancelled snapshots do not invent image outcomes', () => {
  const empty = galleryLaneProgress([], 'gallery-derivation');
  assert.equal(empty.label, '暂无任务'); assert.equal(empty.total, 0); assert.equal(empty.percentage, 0);
  for (const status of ['waiting_reference', 'paused', 'completed_with_failures', 'cancelled']) {
    const snapshot = demand({ status, active: 0, queued: 0, waiting_reference: status === 'waiting_reference' ? 2 : 0,
      total: 4, completed: 1, failed: 1, cancelled: status === 'cancelled' ? 2 : 0 });
    const progress = galleryLaneProgress(galleryProgressBatches([], [snapshot]), 'gallery-derivation');
    assert.equal(progress.completed, 1); assert.equal(progress.failed, 1);
    assert.equal(progress.processed, status === 'cancelled' ? 4 : 2);
  }
});
test('live batches summarize together; when all finish show latest batch without recounting all historical images', () => {
  const batches = galleryProgressBatches([runtime({batchId: 'old', runtimeStatus: 'completed', total: 100, completed: 100}), runtime({batchId: 'new', updatedAt: '2026-09-08T02:00:00Z'})], []);
  assert.equal(galleryLaneProgress(batches, 'gallery-derivation').total, 2);
  batches[1].status = 'completed'; batches[1].active = 0; batches[1].completed = 2;
  assert.equal(galleryLaneProgress(batches, 'gallery-derivation').total, 2);
  assert.equal(galleryLaneProgress(batches, 'gallery-derivation').batches.length, 2);
});
