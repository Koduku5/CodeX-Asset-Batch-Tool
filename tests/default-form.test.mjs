import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setDraftDefaultForm, reconcileDraftDefaults } from '../src/server/screenplay-pipeline/default-form.mjs';
import { IdentityReviewDraftStore } from '../src/server/screenplay-pipeline/identity-review-store.mjs';
import { SeriesAssetLibrary } from '../src/server/series-assets.mjs';
const row = id => ({ draftAssetId: id, assetName: id, category: 'characters', scriptSetting: '', candidateIds: [id],
  identity: { decision: 'new', identityCandidateId: 'a', entityId: '', visualId: '', visualVersion: 0 } });

test('manual default selection is unique among local forms and cannot mutate a reused source', () => {
  const assets = [row('a'), row('b'), { ...row('old'), identity: { ...row('old').identity, decision: 'reuse', entityId: 'H', visualId: 'V', visualVersion: 1 } }];
  const history = structuredClone(assets[2]);
  setDraftDefaultForm(assets, { identityCandidateId: 'a', draftAssetId: 'b' });
  assert.equal(assets[0].defaultAssessment.status, 'non_default'); assert.equal(assets[1].defaultAssessment.status, 'default');
  assert.deepEqual(assets[2], history);
  assert.throws(() => setDraftDefaultForm(assets, { identityCandidateId: 'a', draftAssetId: 'old' }), { code: 'IDENTITY_REVIEW_COMMAND_INVALID' });
  setDraftDefaultForm(assets, { identityCandidateId: 'a', draftAssetId: null });
  assert.equal(assets[1].defaultAssessment.status, 'undetermined');
});

test('changed identity or split membership does not silently inherit the prior default', () => {
  const before = [row('a'), row('b')];
  setDraftDefaultForm(before, { identityCandidateId: 'a', draftAssetId: 'a' });
  const after = structuredClone(before); after[0].identity.identityCandidateId = 'other';
  reconcileDraftDefaults(before, after);
  assert.equal(after[0].defaultAssessment.status, 'undetermined');
  assert.equal(before[0].defaultAssessment.status, 'default');
});

test('default metadata survives immutable draft revisions and a stale revision cannot overwrite it', async t => {
  const root = await mkdtemp(join(tmpdir(), 'default-draft-')); t.after(() => rm(root, { recursive: true, force: true }));
  const store = new IdentityReviewDraftStore(root);
  await mkdir(join(root, 'cache/screenplay/.runtime/transactions'), { recursive: true });
  const sourcePartition = { revisionId: '00000000-0000-4000-8000-000000000001', partitionHash: 'a'.repeat(64) };
  const first = await store.publish({ sourcePartition, expectedCurrentRef: null, operationId: 'first', operationHash: 'b'.repeat(64),
    assets: [row('a'), row('b')], deletedCandidateIds: [], resolvedConflictIds: [] });
  const reference = { revisionId: first.revisionId, draftHash: first.draftHash }, assets = structuredClone(first.assets);
  setDraftDefaultForm(assets, { identityCandidateId: 'a', draftAssetId: 'b' });
  const second = await store.publish({ sourcePartition, expectedCurrentRef: reference, operationId: 'second', operationHash: 'c'.repeat(64),
    assets, deletedCandidateIds: [], resolvedConflictIds: [] });
  assert.equal((await store.readCurrent()).assets[1].defaultAssessment.source, 'manual');
  assert.equal((await store.readArchivedRevision(reference)).assets[1].defaultAssessment, undefined);
  await assert.rejects(store.publish({ sourcePartition, expectedCurrentRef: reference, operationId: 'stale', operationHash: 'd'.repeat(64),
    assets: first.assets, deletedCandidateIds: [], resolvedConflictIds: [] }));
  assert.equal((await store.readCurrent()).draftHash, second.draftHash);
});

test('publishing a local default retains historical defaults and source production authority', async t => {
  const root = await mkdtemp(join(tmpdir(), 'default-publish-')); t.after(() => rm(root, { recursive: true, force: true }));
  const library = new SeriesAssetLibrary(root), initial = await library.create('默认历史');
  const base = { entityKey: 'a', entityId: '', entityName: '小明', category: 'characters', aliases: [], decision: 'new',
    assetId: 'CHAR-001-EP1-S01', assetName: '人工采用名称', scriptSetting: '原文', productionNotes: '人工采用设计',
    defaultAssessment: { status: 'default', reason: '日常穿着', evidenceIds: [], source: 'manual' } };
  const settings = { enabled: true, seriesId: initial.seriesId, seasonNumber: 1 };
  await library.publish({ settings, snapshot: initial, projectId: 's1', sealId: 'first', assets: [base] });
  const prior = await library.read(initial.seriesId), visual = prior.visuals[0];
  await library.publish({ settings: { ...settings, seasonNumber: 2 }, snapshot: prior, projectId: 's2', sealId: 'second',
    assets: [{ ...base, entityId: visual.entityId, assetId: 'CHAR-001-EP8-S02', assetName: '新服装' }] });
  const current = await library.read(initial.seriesId);
  assert.deepEqual(current.visuals[0], visual); assert.equal(current.visuals[1].isDefault, true);
  assert.equal(current.visuals[0].productionNotes, '人工采用设计');
});
