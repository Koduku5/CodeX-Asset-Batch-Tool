import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateRecallAcceptance } from '../tools/verify-screenplay-recall-live.mjs';
import { createNativeEpisodeAcceptanceFixture, createScreenplayRecallAcceptanceCases } from '../tools/test-fixtures/screenplay-recall-acceptance.mjs';

const operation = (ids, representative = ids[0], extra = {}) => ({ candidateIds: ids, identityCandidateId: representative, entityId: '', decision: 'new', ...extra });
const fixtures = createScreenplayRecallAcceptanceCases();

test('live semantic gate requires recalled comparison and correct separate distractors, not just successful output', () => {
  const fixture = fixtures.find(item => item.caseId === 'scar_alias'), id = fixture.candidateLabels;
  const result = { operations: [operation([id.mask, id.doctor]), operation([id.clerk]), operation([id.nurse]), operation([id.other])] };
  assert.equal(evaluateRecallAcceptance(fixture, result).passed, false);
  const ledger = [{ edges: [{ leftCandidateId: id.mask, rightCandidateId: id.doctor }] }];
  assert.equal(evaluateRecallAcceptance(fixture, result, ledger).passed, true);
  result.operations[0].candidateIds.push(id.other); result.operations.pop();
  assert.equal(evaluateRecallAcceptance(fixture, result, ledger).passed, false);
});

test('three-way identity gold verifies every member while distinguishing visual groups', () => {
  const fixture = fixtures.find(item => item.caseId === 'visual_difference'), id = fixture.candidateLabels;
  const ledger = [{ edges: fixture.expected.necessaryComparisons.map(([leftCandidateId, rightCandidateId]) => ({ leftCandidateId, rightCandidateId })) }];
  const result = { operations: [operation([id.uniform]), operation([id.armor, id.cold, id.unspecified], id.uniform), operation([id.other])] };
  assert.equal(evaluateRecallAcceptance(fixture, result, ledger).passed, true);
  result.operations[1] = operation([id.armor, id.unspecified], id.uniform); result.operations.push(operation([id.cold]));
  assert.equal(evaluateRecallAcceptance(fixture, result, ledger).checks.find(check => check.kind === 'same_entity').passed, false);
});

test('source-insufficient gold cannot be satisfied by confident separation or merging', () => {
  const fixture = fixtures.find(item => item.caseId === 'insufficient_source'), id = fixture.candidateLabels;
  const ledger = [{ status: 'source_insufficient', edges: fixture.expected.necessaryComparisons.map(([leftCandidateId, rightCandidateId]) => ({ leftCandidateId, rightCandidateId })) }];
  const result = { operations: Object.values(id).map(value => operation([value])) };
  assert.equal(evaluateRecallAcceptance(fixture, result, ledger).passed, false);
  result.operations.filter(op => [id.dock, id.city].includes(op.identityCandidateId)).forEach(op => { op.decision = 'pending'; });
  assert.equal(evaluateRecallAcceptance(fixture, result, ledger).passed, true);
});

test('native episode fixture is source only and asks all asset domains without fabricating receipts', () => {
  const fixture = createNativeEpisodeAcceptanceFixture();
  assert.equal(fixture.document.phase, 'frozen');
  assert.equal(fixture.document.episodes.length, 1);
  assert.equal(fixture.episodeCandidateResults[0].candidates.length, 0);
  assert.equal(fixture.episodeCandidateResults[0].checkpoints.length, 0);
  assert.deepEqual(fixture.expected.requiredCategories, ['characters', 'scenes', 'props', 'creatures']);
  for (const name of fixture.expected.requiredEntityNames) assert.ok(fixture.sourceText.includes(name));
});
