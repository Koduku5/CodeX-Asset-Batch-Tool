import assert from 'node:assert/strict';
import test from 'node:test';
import { projectHistoricalSnapshot } from '../src/server/screenplay-pipeline/historical-retrieval.mjs';
import { buildAssociationDirectory, coveragePages, compactCoverageInput } from '../src/server/screenplay-pipeline/resolution-plan.mjs';
import { compactCoverageWireInput } from '../src/server/screenplay-pipeline/coverage-input.mjs';
import { buildRelatedMatchTasks } from '../src/server/screenplay-pipeline/matching-case-plan.mjs';

test('historical alias-only source evidence enables descriptive recall and retains its exact source through coverage and resolution', () => {
  const currentSource = 'a'.repeat(64), oldSource = 'b'.repeat(64);
  const quote = text => ({ sceneIndex: 1, text, sourceSpan: { startByte: 0, endByte: Buffer.byteLength(text) } });
  const currentQuote = quote('蒙面客左眉有月牙状旧疤。'), oldQuote = quote('顾医生的左眉有月牙状旧疤。');
  const candidate = { candidateId: 'CAND-EP0001-CHAR-0001', category: 'characters', episodeIndex: 1,
    sourceFingerprint: currentSource, proposedName: '蒙面客', scriptSetting: '', occurrenceFacts: [currentQuote], keyEvidence: [],
    entity: { localId: 'person', name: '蒙面客', aliases: [], evidence: [currentQuote], identityFacts: [], relationships: [], retrievalHints: [] } };
  const seriesId = 'series-00000000-0000-4000-8000-000000000001';
  const authority = { seriesId, entities: [{ entityId: 'old', category: 'characters', name: '陈平',
    aliases: [{ name: '顾医生', scope: { seasonNumber: 1, projectId: 's1' }, evidenceIds: ['old-alias'] }],
    evidenceIds: [], identityFacts: [], relationships: [] }],
  visuals: [{ visualId: 'old-visual', version: 1, entityId: 'old', sourceSeasonNumber: 1, sourceProjectId: 's1', evidenceIds: [], scriptSetting: '' }],
  seasons: [{ seasonNumber: 1, projectId: 's1', sealId: 'old-seal', assets: [{ entityId: 'old', visualId: 'old-visual' }] }],
  evidence: { 'old-alias': { ...oldQuote, sourceFingerprint: oldSource, episodeIndex: 1 } } };
  const snapshot = projectHistoricalSnapshot(authority, { enabled: true, seriesId, seasonNumber: 2 });
  const index = buildAssociationDirectory([candidate], {}, [], {}, snapshot);
  const historical = index.directory.find(item => item.kind === 'historical');
  const clue = index.clues.find(item => item.historicalEvidenceId === 'old-alias');
  assert.deepEqual(historical.clueIds, [clue.clueId]);
  assert.equal(clue.text, oldQuote.text); assert.equal(clue.sourceFingerprint, oldSource);
  const [page] = coveragePages(index);
  const historicalHits = page.retrievalQueries.flatMap(query => query.inspected.filter(hit => hit.candidateId === historical.candidateId));
  assert.ok(historicalHits.length > 0, 'different names must still find the historical alias description');
  assert.ok(historicalHits.some(hit => hit.reasons.some(reason => reason.targetOrigin === 'source' && reason.targetClueIds.includes(clue.clueId))));
  const references = {}, wire = compactCoverageWireInput(compactCoverageInput(page), references);
  const wireClue = wire.clues.map(row => Object.fromEntries(wire.cluesColumns.map((field, offset) => [field, row[offset]])))
    .find(row => references.clues[row.clueId] === clue.clueId);
  assert.equal(wire.texts[wireClue.textId], oldQuote.text);
  assert.equal(references.sources[wireClue.sourceFingerprint], oldSource);
  assert.deepEqual(wireClue.candidateIds.map(id => references.candidates[id]), ['history:old']);
  const [task] = buildRelatedMatchTasks([candidate], snapshot, [], [{ leftCandidateId: candidate.candidateId,
    rightCandidateId: historical.candidateId, clueIds: [clue.clueId], reason: '描述只构成待比较线索' }]);
  assert.equal(task.input.historicalEntities[0].entityId, 'old');
  assert.deepEqual(task.input.historicalEvidence['old-alias'], authority.evidence['old-alias']);
});
