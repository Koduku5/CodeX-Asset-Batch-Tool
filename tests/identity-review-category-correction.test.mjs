import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkbenchFixture } from './fixtures/production-workbench.mjs';
import { applyReviewRelationshipCommand } from '../src/server/screenplay-pipeline/identity-review-relations.mjs';
import { readScreenplayPipelineState } from '../src/server/screenplay-pipeline/state-store.mjs';
import { readEpisodeCandidateResults } from '../src/server/screenplay-pipeline/episode-candidate-store.mjs';

test('two explicitly corrected creature candidates no longer block an unrelated reviewed merge', () => {
  const candidates = ['CHAR-L', 'CREATURE-L', 'CHAR-C', 'CREATURE-C'].map((candidateId) => ({
    candidateId, category: candidateId.startsWith('CHAR-') ? 'characters' : 'creatures'
  }));
  const byId = new Map(candidates.map((candidate) => [candidate.candidateId, candidate]));
  const revision = { deletedCandidateIds: [], assets: candidates.map(({ candidateId }) => ({
    draftAssetId: candidateId, candidateIds: [candidateId], category: 'characters',
    identity: { identityCandidateId: candidateId, entityId: '', visualId: '', visualVersion: 0, decision: 'pending' }
  })) };
  const unchanged = structuredClone(candidates);
  const result = applyReviewRelationshipCommand(revision, { type: 'merge_duplicate',
    draftAssetIds: ['CHAR-L', 'CREATURE-L'], keepDraftAssetId: 'CHAR-L' }, byId);
  assert.equal(result.assets.length, 3);
  assert.deepEqual(result.assets[0].candidateIds, ['CHAR-L', 'CREATURE-L']);
  assert.deepEqual(result.assets.find((asset) => asset.draftAssetId === 'CREATURE-C'), revision.assets[3]);
  assert.deepEqual(candidates, unchanged, 'original extraction categories remain immutable');
  const wrongAnchor = structuredClone(revision);
  wrongAnchor.assets[3].identity.identityCandidateId = 'missing';
  assert.throws(() => applyReviewRelationshipCommand(wrongAnchor, { type: 'keep_independent',
    draftAssetIds: ['CHAR-L'] }, byId), { code: 'IDENTITY_REVIEW_COMMAND_INVALID' });
  const crossover = structuredClone(revision);
  crossover.assets[1].category = 'creatures';
  assert.throws(() => applyReviewRelationshipCommand(crossover, { type: 'merge_duplicate',
    draftAssetIds: ['CHAR-L', 'CREATURE-L'], keepDraftAssetId: 'CHAR-L' }, byId),
  { code: 'IDENTITY_REVIEW_CATEGORY_CROSSOVER' });
});

test('manual category correction reanchors related forms, supports identity/merge/seal, and atomically undoes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-review-category-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { supervisor, project } = await createWorkbenchFixture(root, { ambiguous: true });
  const projectId = project.projectId;
  const { document } = await readScreenplayPipelineState(project.projectRoot, projectId);
  const source = await readEpisodeCandidateResults(project.projectRoot, document);
  let review = await supervisor.startReview({ projectId });
  let operation = 0;
  const apply = async (command) => {
    review = await supervisor.applyReviewCommand({ projectId, sourceRevision: review.draft.reference,
      operationId: `correct-category-${++operation}`, command });
    return review.draft.assets;
  };
  let black = review.draft.assets.find((asset) => asset.assetName === '小明【黑色校服】');
  let white = review.draft.assets.find((asset) => asset.assetName === '小明【白色礼服】');
  let hat = review.draft.assets.find((asset) => asset.assetName.startsWith('黑帽'));
  await apply({ type: 'compare', draftAssetId: hat.draftAssetId, otherDraftAssetId: black.draftAssetId });
  const initial = structuredClone(review.draft.assets);
  black = initial.find((asset) => asset.draftAssetId === black.draftAssetId);
  white = initial.find((asset) => asset.draftAssetId === white.draftAssetId);
  hat = initial.find((asset) => asset.draftAssetId === hat.draftAssetId);
  const changed = await apply({ type: 'change_category', draftAssetId: black.draftAssetId, category: 'creatures' });
  assert.equal(changed.find((asset) => asset.draftAssetId === black.draftAssetId).importanceStale, true);
  assert.equal(changed.find((asset) => asset.draftAssetId === white.draftAssetId).identity.identityCandidateId, white.candidateIds[0]);
  assert.equal(changed.find((asset) => asset.draftAssetId === hat.draftAssetId).identity.decision, 'new');
  review = await supervisor.undoReview({ projectId, sourceRevision: review.draft.reference, operationId: 'undo-category' });
  assert.deepEqual(review.draft.assets, initial);
  for (const asset of [black, white, hat]) {
    await apply({ type: 'change_category', draftAssetId: asset.draftAssetId, category: 'creatures' });
  }
  const corrected = structuredClone(review.draft.assets);
  await apply({ type: 'set_identity', draftAssetId: hat.draftAssetId,
    identity: { identityCandidateId: hat.candidateIds[0], entityId: '', visualId: '', visualVersion: 0, decision: 'new' } });
  const merged = await apply({ type: 'merge_duplicate', draftAssetIds: [hat.draftAssetId, black.draftAssetId], keepDraftAssetId: black.draftAssetId });
  assert.equal(merged.length, initial.length - 1);
  assert.equal(merged.find((asset) => asset.draftAssetId === black.draftAssetId).candidateIds.length,
    black.candidateIds.length + hat.candidateIds.length);
  review = await supervisor.undoReview({ projectId, sourceRevision: review.draft.reference, operationId: 'undo-merge' });
  review = await supervisor.undoReview({ projectId, sourceRevision: review.draft.reference, operationId: 'undo-identity' });
  assert.deepEqual(review.draft.assets, corrected);
  await apply({ type: 'keep_independent', draftAssetIds: [hat.draftAssetId] });
  for (const asset of review.draft.assets) await apply({ type: 'confirm', draftAssetId: asset.draftAssetId });
  const sealed = await supervisor.sealReview({ projectId, sourceRevision: review.draft.reference, operationId: 'seal-corrected' });
  assert.equal(sealed.assets.filter((asset) => asset.category === 'creatures').length, 3);
  assert.deepEqual(await readEpisodeCandidateResults(project.projectRoot, document), source);
});
