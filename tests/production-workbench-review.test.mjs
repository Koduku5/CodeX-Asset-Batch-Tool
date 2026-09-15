import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkbenchFixture } from './fixtures/production-workbench.mjs';
import { readProductionWorkbench } from '../src/server/production-workbench-service.mjs';
import { applyIdentityReviewCommand } from '../src/server/screenplay-pipeline/identity-review-service.mjs';
import { readScreenplayPipelineState } from '../src/server/screenplay-pipeline/state-store.mjs';
import { reviewedFormalReference } from '../src/server/gallery/modern-formal-identity.mjs';
import { readProductionWorkbenchChangeSetReceipt } from '../src/server/production-workbench-change-set.mjs';

test('review persists actual comparison targets and edits entity/form relationships with atomic undo and immutable sources', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-workbench-review-'));
  if (!process.env.KA_KEEP_REVIEW_FIXTURE) t.after(() => rm(root, { recursive: true, force: true }));
  const fixture = await createWorkbenchFixture(root, { ambiguous: true });
  const { project, supervisor, library } = fixture;
  const read = () => readProductionWorkbench(project);
  let review = await supervisor.startReview({ projectId: project.projectId });
  const initialBlack = review.draft.assets.find((asset) => asset.assetName === '小明【黑色校服】');
  const initialHat = review.draft.assets.find((asset) => asset.assetName.startsWith('黑帽'));
  review = await supervisor.applyReviewCommand({ projectId: project.projectId,
    sourceRevision: review.draft.reference, operationId: 'relationship-compare-initial',
    command: { type: 'compare', draftAssetId: initialHat.draftAssetId, otherDraftAssetId: initialBlack.draftAssetId } });
  const before = await read();
  assert.equal(before.review.canInitialize, false);
  assert.equal(before.review.canEdit, true);
  assert.equal(before.assets.length, 7);
  const initialCase = before.review.cases.find((item) => item.sides.some((side) => side.assetName.includes('黑帽')));
  assert.equal(initialCase.sides.length, 2);

  assert.ok(initialCase.sides.every((side) => side.occurrences.length && side.scriptEvidence.length));
  assert.ok(initialCase.sides.every((side) => side.observedName && side.identityEvidence.length));
  const { document } = await readScreenplayPipelineState(project.projectRoot, project.projectId);
  let revision = review.draft.reference;
  let operation = 0;
  const apply = async (command) => {
    const result = await supervisor.applyReviewCommand({ projectId: project.projectId, sourceRevision: revision,
      operationId: `relationship-${++operation}`, command });
    revision = result.draft.reference;
    return read();
  };
  const undo = async () => {
    const result = await supervisor.undoReview({ projectId: project.projectId, sourceRevision: revision, operationId: `undo-${++operation}` });
    revision = result.draft.reference; return read();
  };
  const black = before.assets.find((asset) => asset.assetName === '小明【黑色校服】');
  const white = before.assets.find((asset) => asset.assetName === '小明【白色礼服】');
  const hat = before.assets.find((asset) => asset.assetName.startsWith('黑帽'));
  const reused = before.assets.find((asset) => asset.isReuse);
  const series = (await library.list())[0];
  const originalLibrary = await readFile(join(await library.path(series.seriesId), 'library.json'));

  const independent = await apply({ type: 'keep_independent', draftAssetIds: [hat.draftAssetId] });
  assert.deepEqual(independent.assets.find((asset) => asset.key === black.key), black,
    'making the reviewed candidate independent leaves the comparison asset and its production definition untouched');
  assert.deepEqual(independent.assets.find((asset) => asset.key === white.key), white,
    'the comparison entity keeps its other existing visual forms');
  assert.notEqual(independent.assets.find((asset) => asset.key === hat.key).entityId,
    independent.assets.find((asset) => asset.key === black.key).entityId);
  assert.equal(independent.review.cases.length, 0);
  const assigned = await apply({ type: 'assign_entity', draftAssetId: hat.draftAssetId, targetDraftAssetId: white.draftAssetId });
  assert.equal(assigned.assets.length, 7, 'same entity never merges visual forms');
  assert.equal(assigned.assets.find((asset) => asset.key === hat.key).entityId, assigned.assets.find((asset) => asset.key === white.key).entityId);
  const detachedAnchor = await apply({ type: 'detach_entity', draftAssetId: black.draftAssetId });
  assert.notEqual(detachedAnchor.assets.find((asset) => asset.key === black.key).entityId, detachedAnchor.assets.find((asset) => asset.key === white.key).entityId);
  assert.equal(detachedAnchor.assets.find((asset) => asset.key === hat.key).entityId, detachedAnchor.assets.find((asset) => asset.key === white.key).entityId);
  const restoredAnchor = await undo();
  assert.deepEqual(restoredAnchor.assets, assigned.assets, 'undo restores collateral representative changes');

  const mergeSourceRevision = revision;
  const mergeOperationId = `relationship-${++operation}`;
  const mergeCommand = { type: 'merge_duplicate', draftAssetIds: [hat.draftAssetId, black.draftAssetId], keepDraftAssetId: black.draftAssetId };
  const mergeResult = await supervisor.applyReviewCommand({ projectId: project.projectId,
    sourceRevision: mergeSourceRevision, operationId: mergeOperationId, command: mergeCommand });
  revision = mergeResult.draft.reference;
  assert.equal(mergeResult.workbenchChangeSet.operationId, mergeOperationId);
  assert.deepEqual(mergeResult.workbenchChangeSet.index.removedKeys, [hat.key]);
  assert.ok(mergeResult.workbenchChangeSet.index.upserts.some(item => item.key === black.key));
  assert.ok(mergeResult.workbenchChangeSet.review.entityTargets.length,
    'the authoritative change set carries current entity targets without a legacy workbench payload');
  assert.equal(mergeResult.workbenchChangeSet.keyMappings.find(item => item.fromKey === hat.key).toKey, black.key);
  assert.deepEqual(await readProductionWorkbenchChangeSetReceipt(project, mergeOperationId), mergeResult.workbenchChangeSet);
  const replay = await supervisor.applyReviewCommand({ projectId: project.projectId,
    sourceRevision: mergeSourceRevision, operationId: mergeOperationId, command: mergeCommand });
  assert.deepEqual(replay.workbenchChangeSet, mergeResult.workbenchChangeSet,
    'an unknown response can reconcile by replaying the original immutable operation');
  const merged = await read();
  assert.equal(merged.assets.length, 6);
  const combined = merged.assets.find((asset) => asset.key === black.key);
  assert.equal(combined.assetName, black.assetName);
  assert.equal(combined.scriptSetting, black.scriptSetting, 'user-selected definition is retained, not redesigned');
  assert.equal(combined.occurrences.length, 3);
  assert.equal(combined.importance.source, 'program');

  const split = await apply({ type: 'split', draftAssetId: black.draftAssetId, assets: [
    { assetName: black.assetName, category: black.category, candidateIds: black.candidateIds },
    { assetName: hat.assetName, category: hat.category, candidateIds: hat.candidateIds }
  ] });
  assert.equal(split.assets.length, 7);
  const splitRows = split.assets.filter((asset) => [black.assetName, hat.assetName].includes(asset.assetName));
  assert.equal(splitRows[0].entityId, splitRows[1].entityId);
  assert.equal(splitRows.reduce((count, asset) => count + asset.occurrences.length, 0), 3);
  await undo();
  const beforeCompare = await read();
  const compared = await apply({ type: 'compare', draftAssetId: black.draftAssetId, otherDraftAssetId: white.draftAssetId });
  assert.ok(compared.review.cases.some((item) => item.sides.some((side) => side.assetName === white.assetName)));
  assert.deepEqual((await read()).review.cases, compared.review.cases);
  const comparisonDecided = await apply({ type: 'assign_entity', draftAssetId: black.draftAssetId, targetDraftAssetId: white.draftAssetId });
  assert.equal(comparisonDecided.review.cases.some((item) => item.caseId === `workbench-${black.draftAssetId}`), false);
  assert.deepEqual((await undo()).review.cases, compared.review.cases);
  assert.deepEqual((await undo()).assets, beforeCompare.assets);

  for (const command of [
    { type: 'rename', draftAssetId: reused.draftAssetId, assetName: '非法改来源' },
    { type: 'change_category', draftAssetId: reused.draftAssetId, category: 'props' },
    { type: 'split', draftAssetId: reused.draftAssetId, assets: [] }
  ]) await assert.rejects(applyIdentityReviewCommand({ projectRoot: project.projectRoot, document, sourceRevision: revision,
    operationId: `readonly-${++operation}`, command }), { code: 'IDENTITY_REVIEW_REUSE_READONLY' });
  await assert.rejects(applyIdentityReviewCommand({ projectRoot: project.projectRoot, document, sourceRevision: revision,
    operationId: `invalid-source-${++operation}`, command: { type: 'set_identity', draftAssetId: reused.draftAssetId,
      identity: { ...reused.identity, entityId: 'unknown-historical-entity' } } }), { code: 'SERIES_ENTITY_INVALID' });
  await apply({ type: 'detach_entity', draftAssetId: reused.draftAssetId });
  const renamed = await apply({ type: 'rename', draftAssetId: reused.draftAssetId, assetName: '本季新人物' });
  assert.equal(renamed.assets.find((asset) => asset.key === reused.key).isReuse, false);
  await undo(); await undo();
  const deleted = await apply({ type: 'delete', draftAssetId: reused.draftAssetId });
  assert.equal(deleted.assets.some((asset) => asset.key === reused.key), false);
  const restored = await undo();
  assert.equal(restored.assets.find((asset) => asset.key === reused.key).isReuse, true);
  const oldEntity = restored.review.entityTargets.find((target) => target.entityId === reused.identity.entityId && target.visuals.length);
  const oldVisual = oldEntity.visuals[0];
  await apply({ type: 'assign_entity', draftAssetId: white.draftAssetId, entityId: oldEntity.entityId });
  const referenced = await apply({ type: 'set_reference', draftAssetId: white.draftAssetId,
    visualId: oldVisual.visualId, visualVersion: oldVisual.visualVersion });
  const explicit = referenced.assets.find((asset) => asset.key === white.key).identity;
  assert.equal(explicit.referenceVisualId, oldVisual.visualId);
  assert.equal(explicit.referenceVisualVersion, oldVisual.visualVersion);
  assert.deepEqual(reviewedFormalReference(explicit, await library.read(series.seriesId)), {
    referenceVisualId: oldVisual.visualId, referenceVisualVersion: oldVisual.visualVersion, referenceUnresolved: false });
  await assert.rejects(applyIdentityReviewCommand({ projectRoot: project.projectRoot, document, sourceRevision: revision,
    operationId: `wrong-reference-${++operation}`, command: { type: 'set_reference', draftAssetId: white.draftAssetId,
      visualId: oldVisual.visualId, visualVersion: oldVisual.visualVersion + 1 } }), { code: 'SERIES_REFERENCE_INVALID' });
  const cleared = await apply({ type: 'set_reference', draftAssetId: white.draftAssetId, visualId: '', visualVersion: 0 });
  assert.equal(cleared.assets.find((asset) => asset.key === white.key).identity.referenceVisualId, undefined);
  assert.deepEqual((await undo()).assets.find((asset) => asset.key === white.key).identity, explicit);
  assert.deepEqual(await readFile(join(await library.path(series.seriesId), 'library.json')), originalLibrary);
  const detached = await apply({ type: 'detach_entity', draftAssetId: reused.draftAssetId });
  const detachedPerson = detached.assets.find(asset => asset.key === reused.key);
  assert.notEqual(detachedPerson.entityId, reused.entityId);
  const selectedHero = await apply({ type: 'set_protagonists', selectedEntityIds: [detachedPerson.entityId],
    expectedRevision: detached.directoryImportance.selection.revision });
  assert.deepEqual(selectedHero.directoryImportance.selection.selectedEntityIds, [detachedPerson.entityId]);
  assert.equal(selectedHero.assets.find(asset => asset.key === reused.key).importance.level, 'core');
  if (process.env.KA_KEEP_REVIEW_FIXTURE) console.log(JSON.stringify({ reviewFixture: root, projectId: project.projectId,
    softwareRoot: fixture.workspace.softwareRoot, engineRoot: join(root, 'engine') }));
});
