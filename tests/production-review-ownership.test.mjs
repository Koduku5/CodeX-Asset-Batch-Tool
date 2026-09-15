import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createWorkbenchFixture } from './fixtures/production-workbench.mjs';
import { readProductionWorkbench } from '../src/server/production-workbench-service.mjs';

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'ka-review-ownership-'));
  t.after(async () => { assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep)); await rm(root, { recursive: true, force: true }); });
  const fixture = await createWorkbenchFixture(root, { ambiguous: true });
  let review = await fixture.supervisor.startReview({ projectId: fixture.project.projectId });
  let operation = 0;
  const black = review.draft.assets.find(a => a.assetName === '小明【黑色校服】');
  const hat = review.draft.assets.find(a => a.assetName.startsWith('黑帽'));
  review = await fixture.supervisor.applyReviewCommand({ projectId: fixture.project.projectId,
    sourceRevision: review.draft.reference, operationId: `ownership-${++operation}`,
    command: { type: 'compare', draftAssetId: hat.draftAssetId, otherDraftAssetId: black.draftAssetId } });
  return { ...fixture, read: () => readProductionWorkbench(fixture.project), apply: async (command) => {
    review = await fixture.supervisor.applyReviewCommand({ projectId: fixture.project.projectId,
      sourceRevision: review.draft.reference, operationId: `ownership-${++operation}`, command });
    return review;
  } };
}

test('merged candidates form one review side while preserving all extraction evidence and current category', async (t) => {
  const fixture = await setup(t);
  const before = await fixture.read();
  const black = before.assets.find(a => a.assetName === '小明【黑色校服】');
  const hat = before.assets.find(a => a.assetName.startsWith('黑帽'));
  const candidates = [...black.candidateIds, ...hat.candidateIds];
  await fixture.apply({ type: 'merge_duplicate', draftAssetIds: [black.draftAssetId, hat.draftAssetId], keepDraftAssetId: black.draftAssetId });
  await fixture.apply({ type: 'set_identity', draftAssetId: black.draftAssetId,
    identity: { ...black.identity, decision: 'pending' } });
  const after = await fixture.read();
  const reviewCase = after.review.cases.find(c => c.caseId === `workbench-${black.draftAssetId}`);
  assert.equal(reviewCase.sides.length, 1, 'already merged candidates cannot be opposing editable sides');
  const side = reviewCase.sides[0];
  assert.deepEqual(side.candidateIds, candidates);
  assert.equal(side.category, black.category);
  for (const text of [...black.scriptEvidence, ...hat.scriptEvidence].map(e => e.text)) {
    assert.ok(side.scriptEvidence.some(e => e.text === text), `preserved quote: ${text}`);
  }
  assert.ok(side.observedName.includes('小明') && side.observedName.includes('黑帽男子'));
  await fixture.apply({ type: 'keep_independent', draftAssetIds: [black.draftAssetId] });
  assert.equal((await fixture.read()).review.cases.length, 0);
});

test('confirming the existing category of a reused form leaves its source immutable and still rejects real changes', async (t) => {
  const fixture = await setup(t);
  const before = await fixture.read();
  const reused = before.assets.find(a => a.isReuse);
  const series = (await fixture.library.list())[0];
  const sourcePath = join(await fixture.library.path(series.seriesId), 'library.json');
  const original = await readFile(sourcePath);
  await fixture.apply({ type: 'change_category', draftAssetId: reused.draftAssetId, category: reused.category });
  const confirmed = (await fixture.read()).assets.find(a => a.key === reused.key);
  for (const key of ['identity', 'category', 'scriptSetting', 'productionNotes', 'assetName']) assert.deepEqual(confirmed[key], reused[key]);
  await assert.rejects(fixture.apply({ type: 'change_category', draftAssetId: reused.draftAssetId, category: 'props' }), { code: 'IDENTITY_REVIEW_REUSE_READONLY' });
  assert.deepEqual(await readFile(sourcePath), original);
});

test('same-category names owned by different entities remain visible until the names differ', async (t) => {
  const fixture = await setup(t);
  const before = await fixture.read();
  const black = before.assets.find(a => a.assetName === '小明【黑色校服】');
  const hat = before.assets.find(a => a.assetName.startsWith('黑帽'));
  const ids = [black.draftAssetId, hat.draftAssetId];
  await fixture.apply({ type: 'rename', draftAssetId: hat.draftAssetId, assetName: black.assetName });
  await fixture.apply({ type: 'keep_independent', draftAssetIds: ids });
  const pending = await fixture.read();
  for (const id of ids) {
    const conflict = pending.review.cases.find(c => c.caseId === `workbench-${id}`);
    assert.ok(conflict?.conflictTypes.includes('name'), 'confirming does not resolve a remaining duplicate name');
    assert.ok(ids.every(other => conflict.sides.some(s => s.draftAssetId === other)), 'both current owners are visible for comparison');
  }
  assert.deepEqual(pending.assets.flatMap(a => a.candidateIds).sort(), before.assets.flatMap(a => a.candidateIds).sort());
  await fixture.apply({ type: 'rename', draftAssetId: hat.draftAssetId, assetName: hat.assetName });
  const resolved = await fixture.read();
  assert.ok(resolved.review.cases.filter(c => ids.includes(c.caseId.slice('workbench-'.length)))
    .every(c => !c.conflictTypes.includes('name')));
});

test('three scene namesakes offer actionable pairs and preserve the remaining conflict after one merge', async (t) => {
  const fixture = await setup(t);
  const before = await fixture.read();
  const selected = before.assets.filter(a => !a.isReuse && a.category === 'scenes');
  assert.equal(selected.length, 3);
  for (const asset of selected) await fixture.apply({ type: 'rename', draftAssetId: asset.draftAssetId, assetName: '同名待核对' });
  await fixture.apply({ type: 'keep_independent', draftAssetIds: selected.map(a => a.draftAssetId) });
  const pending = await fixture.read();
  for (const asset of selected) {
    const conflict = pending.review.cases.find(c => c.caseId === `workbench-${asset.draftAssetId}`);
    assert.equal(conflict.sides.length, 2, 'a larger collision set must not disable two-party review actions');
    assert.equal(conflict.draftAssetIds[0], asset.draftAssetId);
  }
  const pair = pending.review.cases.find(c => c.caseId === `workbench-${selected[0].draftAssetId}`).draftAssetIds;
  await fixture.apply({ type: 'merge_duplicate', draftAssetIds: pair, keepDraftAssetId: pair[0] });
  const after = await fixture.read();
  assert.equal(after.assets.filter(a => a.assetName === '同名待核对').length, 2);
  assert.ok(after.review.cases.some(c => c.conflictTypes.includes('name')));
  assert.deepEqual(after.assets.flatMap(a => a.candidateIds).sort(), before.assets.flatMap(a => a.candidateIds).sort());
});
