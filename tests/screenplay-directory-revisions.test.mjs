import test from 'node:test';
import assert from 'node:assert/strict';
import { buildEpisodeAssetDirectory } from '../src/server/screenplay-pipeline/episode-asset-directory.mjs';

const quote = n => ({ sceneIndex: n, sourceSpan: { startByte: n * 100, endByte: n * 100 + 10 }, text: `第${n}集原文` });
const candidate = (n, id, name, association = {}, revision = null) => ({
  candidateId: `c-${n}-${id}`, episodeIndex: n, category: 'characters',
  association: { entityId: null, visualId: null, ...association },
  entity: { localId: `e-${n}-${id}`, name, aliases: [], evidence: [quote(n)], revision,
    identityFacts: [{ statement: '禁军统领', qualification: '曾任', evidence: [quote(n)] }], relationships: [] },
  proposedName: '常服', scriptSetting: '', visualDescription: '', keyEvidence: [], occurrenceFacts: [quote(n)]
  , visualScope: { basis: 'observation', appliesTo: [quote(n)], temporaryStates: [] }
});
const append = (previous, n, candidates) => buildEpisodeAssetDirectory({ sourceFingerprint: 'source',
  previousRevision: previous?.revision ?? null, episodeIndex: n, candidates, checkpoints: [] }, previous);

test('identical qualified facts retain twenty sources and late naming keeps stable IDs', () => {
  let d = append(null, 1, [candidate(1, 'a', '蒙面人')]);
  const entityId = d.entities[0].entityId, visualId = d.visuals[0].visualId;
  for (let n = 2; n <= 20; n++) d = append(d, n, [candidate(n, 'a', '蒙面人', { entityId, visualId }, n === 20
    ? { canonicalName: '李明', mergeEntityIds: [], moveCandidateIds: [], evidence: [quote(n)] } : null)]);
  assert.equal(d.entities[0].identityFacts.length, 1);
  assert.equal(d.entities[0].identityFacts[0].evidence.length, 20);
  assert.equal(d.entities[0].identityFacts[0].qualification, '曾任');
  assert.equal(d.entities[0].name, '李明');
  assert.equal(d.visuals[0].visualId, visualId);
  assert.equal(d.visuals[0].assetName, '李明【常服】');
  assert.equal(d.assertions.length, 20);
  assert.equal(d.assertions[0].entity.name, '蒙面人');
  assert.equal(d.revisions.length, 1);
});

test('evidence-backed merge and later split retain originals and current candidate mappings', () => {
  let d = append(null, 1, [candidate(1, 'a', '蒙面人'), candidate(1, 'b', '李明')]);
  const [a, b] = d.entities.map(e => e.entityId);
  d = append(d, 2, [candidate(2, 'b', '李明', { entityId: b },
    { canonicalName: null, mergeEntityIds: [a], moveCandidateIds: [], evidence: [quote(2)] })]);
  assert.equal(d.entities.filter(e => !e.redirectTo).length, 1);
  assert.equal(d.entities.find(e => e.entityId === a).redirectTo, b);
  assert.equal(d.bindings.find(x => x.candidateId === 'c-1-a').entityId, b);
  d = append(d, 3, [candidate(3, 'c', '假扮者', {},
    { canonicalName: null, mergeEntityIds: [], moveCandidateIds: ['c-1-a'], evidence: [quote(3)] })]);
  const c = d.entities.find(e => e.name === '假扮者');
  assert.equal(d.bindings.find(x => x.candidateId === 'c-1-a').entityId, c.entityId);
  assert.equal(d.entities.find(e => e.entityId === a).redirectTo, b);
  assert.equal(d.assertions.find(x => x.candidateId === 'c-1-a').entity.name, '蒙面人');
  assert.equal(d.revisions.length, 2);
  assert.throws(() => append(d, 4, [candidate(4, 'b', '李明', { entityId: b },
    { canonicalName: null, mergeEntityIds: ['unknown'], moveCandidateIds: [], evidence: [quote(4)] })]), /引用/);
});

test('fact references cannot import another subject or discard qualifications', () => {
  const d = append(null, 1, [candidate(1, 'a', '甲'), candidate(1, 'b', '乙')]);
  const a = d.entities[0], b = d.entities[1];
  const next = candidate(2, 'a', '甲', { entityId: a.entityId });
  next.entity.identityFacts[0].existingFactId = b.identityFacts[0].factId;
  assert.throws(() => append(d, 2, [next]), /规范事实引用/);
  next.entity.identityFacts[0].existingFactId = a.identityFacts[0].factId;
  next.entity.identityFacts[0].qualification = '自称';
  assert.throws(() => append(d, 2, [next]), /规范事实引用/);
  next.entity.identityFacts[0].existingFactId = null;
  const revised = append(d, 2, [next]);
  assert.deepEqual(revised.entities[0].identityFacts.map(f => f.qualification), ['曾任', '自称']);
});

test('renaming a relationship target refreshes its display without changing the relationship ID', () => {
  const a = candidate(1, 'a', '甲'), b = candidate(1, 'b', '蒙面人');
  a.entity.relationships = [{ targetName: '蒙面人', targetLocalId: b.entity.localId,
    relation: '上级', qualification: '曾经', evidence: [quote(1)] }];
  const initial = append(null, 1, [a, b]);
  const target = initial.entities[1].entityId;
  const changed = append(initial, 2, [candidate(2, 'b', '乙', { entityId: target },
    { canonicalName: '乙', mergeEntityIds: [], moveCandidateIds: [], evidence: [quote(2)] })]);
  assert.equal(changed.entities[0].relationships[0].targetName, '乙');
  assert.equal(changed.entities[0].relationships[0].factId, initial.entities[0].relationships[0].factId);
  assert.equal(initial.entities[0].relationships[0].targetName, '蒙面人');
});

test('an explicit later reference binds an unresolved relationship without losing its sources', () => {
  const a = candidate(1, 'a', '甲'), b = candidate(1, 'b', '乙'), c = candidate(1, 'c', '丙');
  a.entity.relationships = [{ targetName: '乙', targetLocalId: null, existingTargetEntityId: null,
    existingFactId: null, relation: '哥哥', qualification: '', evidence: [quote(1)] }];
  const initial = append(null, 1, [a, b, c]);
  const [source, target, other] = initial.entities;
  const next = candidate(2, 'a', '甲', { entityId: source.entityId });
  next.entity.relationships = [{ ...a.entity.relationships[0],
    existingFactId: source.relationships[0].factId, existingTargetEntityId: target.entityId,
    evidence: [quote(2)] }];
  const resolved = append(initial, 2, [next]);
  const relationship = resolved.entities[0].relationships[0];
  assert.equal(relationship.factId, source.relationships[0].factId);
  assert.equal(relationship.targetEntityId, target.entityId);
  assert.equal(relationship.evidence.length, 2);
  assert.equal(initial.entities[0].relationships[0].targetEntityId, null);
  const later = append(resolved, 3, [candidate(3, 'a', '甲', { entityId: source.entityId })]);
  assert.equal(later.entities[0].relationships[0].targetEntityId, target.entityId);
  const rebind = candidate(4, 'a', '甲', { entityId: source.entityId });
  rebind.entity.relationships = [{ ...next.entity.relationships[0], existingTargetEntityId: other.entityId }];
  assert.throws(() => append(later, 4, [rebind]), /规范事实引用/);
  const changedMeaning = structuredClone(next);
  changedMeaning.entity.relationships[0].relation = '下属';
  assert.throws(() => append(initial, 2, [changedMeaning]), /规范事实引用/);
  rebind.entity.relationships[0].existingTargetEntityId = target.entityId;
  rebind.entity.relationships[0].relation = '下属';
  assert.throws(() => append(later, 4, [rebind]), /规范事实引用/);
});

test('merging a relationship target retains one canonical fact and all explicit references', () => {
  const a = candidate(1, 'a', '甲'), b = candidate(1, 'b', '乙'), c = candidate(1, 'c', '丙');
  a.entity.relationships = [{ targetName: '乙', targetLocalId: b.entity.localId,
    relation: '哥哥', qualification: '', evidence: [quote(1)] }];
  const initial = append(null, 1, [a, b, c]);
  const [source, target, canonicalTarget] = initial.entities;
  const next = candidate(2, 'a', '甲', { entityId: source.entityId });
  next.entity.relationships = [{ targetName: '乙', targetLocalId: null,
    existingTargetEntityId: target.entityId, existingFactId: source.relationships[0].factId,
    relation: '哥哥', qualification: '', evidence: [quote(2)] }];
  const extended = append(initial, 2, [next]);
  const merged = append(extended, 3, [candidate(3, 'c', '丙', { entityId: canonicalTarget.entityId },
    { canonicalName: null, mergeEntityIds: [target.entityId], moveCandidateIds: [], evidence: [quote(3)] })]);
  assert.equal(merged.entities[0].relationships.length, 1);
  assert.equal(merged.entities[0].relationships[0].factId, source.relationships[0].factId);
  assert.equal(merged.entities[0].relationships[0].targetEntityId, canonicalTarget.entityId);
  assert.equal(merged.entities[0].relationships[0].evidence.length, 2);
});

test('a reference after splitting its target uses the current fact while retaining original assertions', () => {
  const a = candidate(1, 'a', '甲'), b = candidate(1, 'b', '乙');
  a.entity.relationships = [{ targetName: '乙', targetLocalId: b.entity.localId,
    relation: '哥哥', qualification: '', evidence: [quote(1)] }];
  const initial = append(null, 1, [a, b]);
  const split = append(initial, 2, [candidate(2, 'c', '丙', {},
    { canonicalName: null, mergeEntityIds: [], moveCandidateIds: [b.candidateId], evidence: [quote(2)] })]);
  const target = split.entities.find(e => e.name === '丙');
  const source = split.entities[0];
  const next = candidate(3, 'a', '甲', { entityId: source.entityId });
  next.entity.relationships = [{ targetName: '丙', targetLocalId: null,
    existingTargetEntityId: target.entityId, existingFactId: source.relationships[0].factId,
    relation: '哥哥', qualification: '', evidence: [quote(3)] }];
  const resolved = append(split, 3, [next]);
  const later = append(resolved, 4, [candidate(4, 'a', '甲', { entityId: source.entityId })]);
  assert.equal(later.entities[0].relationships.length, 1);
  assert.equal(later.entities[0].relationships[0].targetEntityId, target.entityId);
  assert.equal(later.entities[0].relationships[0].factId, source.relationships[0].factId);
  assert.equal(later.entities[0].relationships[0].evidence.length, 2);
  assert.equal(later.assertions[0].entity.relationships[0].targetLocalId, b.entity.localId);
});
