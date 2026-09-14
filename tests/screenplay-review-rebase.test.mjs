import test from 'node:test';
import assert from 'node:assert/strict';
import { rebaseDirectoryReview } from '../src/server/screenplay-pipeline/directory-review-rebase.mjs';
import { separateReviewState, assertReviewOccurrenceOwnership, selectReviewCandidates } from '../src/server/screenplay-pipeline/review-occurrence-selection.mjs';
import { applyReviewRelationshipCommand } from '../src/server/screenplay-pipeline/identity-review-relations.mjs';
const asset = (name, ids = ['c1']) => ({ draftAssetId: 'v1', category: 'characters', assetName: name,
  scriptSetting: '', candidateIds: ids, identity: { identityCandidateId: 'c1', entityId: '', visualId: '', visualVersion: 0, decision: 'new' } });
test('new occurrences rebase onto a manual name without replacing it', () => {
  const result = rebaseDirectoryReview({ current: { assets: [asset('手工名')], deletedCandidateIds: [], localConflicts: [] },
    baseline: [asset('原名')], incoming: [asset('原名', ['c1', 'c2'])], directoryHash: 'next' });
  assert.equal(result.assets[0].assetName, '手工名');
  assert.deepEqual(result.assets[0].candidateIds, ['c1', 'c2']);
  assert.deepEqual(result.localConflicts, []);
});
test('a machine rename conflicts locally with a manual rename and retains the manual value', () => {
  const result = rebaseDirectoryReview({ current: { assets: [asset('手工名')], deletedCandidateIds: [], localConflicts: [] },
    baseline: [asset('原名')], incoming: [asset('后文揭名', ['c1', 'c2'])], directoryHash: 'next' });
  assert.equal(result.assets[0].assetName, '手工名');
  assert.equal(result.localConflicts.length, 1);
  assert.deepEqual(result.localConflicts[0].conflictTypes, ['name']);
});

test('a temporary state can become a visual without duplicating the other appearance in the same candidate', () => {
  const dry = { sceneIndex: 1, text: '穿着女仆装', sourceSpan: { startByte: 10, endByte: 30 } };
  const wet = { sceneIndex: 1, text: '洗浴后湿发', sourceSpan: { startByte: 40, endByte: 60 } };
  const candidate = { candidateId: 'c1', visualDescription: '', keyEvidence: [], occurrenceFacts: [dry, wet], visualScope: [
    { basis: 'observation', appliesTo: [dry], temporaryStates: [] },
    { basis: 'recollection', appliesTo: [wet], temporaryStates: [{ state: '湿发', evidence: [wet] }] }] };
  const byId = new Map([['c1', candidate]]);
  const current = { assets: [asset('女仆装')], deletedCandidateIds: [] };
  const changed = separateReviewState(current, { draftAssetId: 'v1', candidateId: 'c1', stateIndex: 0, assetName: '湿发女仆装' }, 'split-state', byId);
  assertReviewOccurrenceOwnership(changed, byId);
  assert.equal(changed.assets.length, 2);
  assert.deepEqual(selectReviewCandidates(changed.assets[0], byId)[0].occurrenceFacts, [dry]);
  assert.deepEqual(selectReviewCandidates(changed.assets[1], byId)[0].occurrenceFacts, [wet]);
  assert.deepEqual(selectReviewCandidates(changed.assets[0], byId)[0].visualScope.map(scope => scope.basis), ['observation']);
  assert.deepEqual(selectReviewCandidates(changed.assets[1], byId)[0].visualScope.map(scope => scope.basis), ['recollection']);
  assert.equal(selectReviewCandidates(changed.assets[0], byId)[0].visualDescription, '');
  assert.equal(selectReviewCandidates(changed.assets[1], byId)[0].visualDescription, wet.text);
  assert.deepEqual(selectReviewCandidates(changed.assets[1], byId)[0].keyEvidence, [wet]);
  assert.deepEqual(current.assets[0], asset('女仆装'));
  const merged = applyReviewRelationshipCommand(changed, { type: 'merge_duplicate',
    draftAssetIds: changed.assets.map(item => item.draftAssetId), keepDraftAssetId: 'v1' }, byId);
  assertReviewOccurrenceOwnership(merged, byId);
  assert.deepEqual(selectReviewCandidates(merged.assets[0], byId)[0].occurrenceFacts, [dry, wet]);
  assert.equal(selectReviewCandidates(merged.assets[0], byId)[0].visualDescription, wet.text);
  const deleted = { assets: [changed.assets[0]], deletedCandidateIds: [], deletedOccurrenceKeys: changed.assets[1].occurrenceSelection };
  assertReviewOccurrenceOwnership(deleted, byId);
  const rebased = rebaseDirectoryReview({ current: deleted, baseline: current.assets, incoming: current.assets, directoryHash: 'next' });
  assertReviewOccurrenceOwnership(rebased, byId);
  assert.equal(rebased.assets.length, 1);
  assert.throws(() => assertReviewOccurrenceOwnership({ assets: [asset('重复'), ...changed.assets], deletedCandidateIds: [] }, byId), /重复/);
});
