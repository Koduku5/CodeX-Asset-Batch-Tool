import assert from 'node:assert/strict';
import test from 'node:test';
import { recordCoverageResults, applyCoverageObligations } from '../src/server/screenplay-pipeline/resolution-coverage.mjs';
import { runParallelAssetMatching } from '../src/server/screenplay-pipeline/parallel-asset-matching.mjs';
import { validateResolutionResult } from '../src/server/screenplay-pipeline/resolution-contracts.mjs';
import { compactMatchingInput } from '../src/server/screenplay-pipeline/matching-input.mjs';
import { resolutionResultFixture, coverageAnswerFixture, defaultAssessmentFixture } from './fixtures/screenplay-resolution.mjs';

const current = 'a'.repeat(64), previous = 'd'.repeat(64);
const candidate = (id, name = id) => ({ candidateId: id, proposedName: name, category: 'characters', episodeIndex: 1,
  sourceFingerprint: current, scriptSetting: '', keyEvidence: [], occurrenceFacts: [],
  entity: { localId: id, name, aliases: [], evidence: [{ text: `${name}出现。`, sceneIndex: id.startsWith('b') ? 2 : 1,
    sourceSpan: { startByte: 0, endByte: Buffer.byteLength(`${name}出现。`) } }] } });
const invocationFor = candidates => ({ inputFingerprint: 'b'.repeat(64), sourceFingerprint: current,
  rules: { fingerprint: 'c'.repeat(64) }, episodeCandidateResults: [{ candidates }] });
const operation = id => ({ type: 'group', category: 'characters', candidateIds: [id], referenceCandidateId: id,
  identityCandidateId: id, decision: 'new', entityId: '', visualId: '', visualVersion: 0, reviewReasons: [],
  defaultAssessment: defaultAssessmentFixture() });
const resolve = input => ({ results: input.cases.map(item => ({ ...resolutionResultFixture(item.taskId),
  operations: item.candidates.map(row => operation(row.candidateId)) })) });

test('review boundary: a repeated coverage pass does not erase source insufficiency without evidence resolution', () => {
  const state = {};
  const item = { clueId: 'clue', disposition: 'source_insufficient', reason: '关系指向缺乏证据', candidateIds: ['a'] };
  const output = disposition => [{ task: { resultKey: disposition, validation: { members: [{ candidateId: 'a' }] } },
    result: { ...resolutionResultFixture('coverage-a'), clueDispositions: [{ ...item, disposition }] } }];
  recordCoverageResults(state, output('source_insufficient'));
  recordCoverageResults(state, output('no_association'));
  assert.equal(applyCoverageObligations([{ ...resolutionResultFixture('a'), operations: [operation('a')] }], state)[0].decision, 'pending');
});

test('review boundary: default assessment reason is validated before a result is accepted and cached', () => {
  const members = [candidate('a')], invocation = invocationFor(members);
  const output = { ...resolutionResultFixture('a'), operations: [{ ...operation('a'),
    defaultAssessment: { status: 'default', reason: '   ', evidenceIds: [], source: 'agent' } }] };
  assert.throws(() => validateResolutionResult(output, { invocation, members, kind: 'resolution', taskId: 'a',
    directoryIds: ['a'], currentDirectoryIds: ['a'], clueIds: [], focus: [],
    input: { historicalEntities: [], historicalVisuals: [], evidence: {}, historicalEvidence: {} } }));
});

test('review boundary: default assessment cannot cite evidence that was never supplied', () => {
  const members = [candidate('a')], invocation = invocationFor(members);
  const output = { ...resolutionResultFixture('a'), operations: [{ ...operation('a'),
    defaultAssessment: { status: 'default', reason: '这是日常形态', evidenceIds: ['invented'], source: 'agent' } }] };
  assert.throws(() => validateResolutionResult(output, { invocation, members, kind: 'resolution', taskId: 'a',
    directoryIds: ['a'], currentDirectoryIds: ['a'], clueIds: [], focus: [],
    input: { historicalEntities: [], historicalVisuals: [], evidence: {}, historicalEvidence: {} } }));
});

test('review boundary: coverage sees the failure of its own historical context request', async () => {
  const candidates = [candidate('a', '旧人')], inputs = [];
  const snapshot = { entities: [{ entityId: 'H', category: 'characters', name: '旧人', aliases: [] }],
    visuals: [{ entityId: 'H', visualId: 'V', version: 1, evidenceIds: ['old'] }],
    evidence: { old: { sourceFingerprint: previous, episodeIndex: 1, sceneIndex: 1, text: '旧人归来。' } } };
  await assert.doesNotReject(runParallelAssetMatching({ invocation: invocationFor(candidates), snapshot,
    readHistoricalContext: async () => { throw Object.assign(new Error('已冻结的历史原文当前不可用'), { code: 'HISTORICAL_SOURCE_UNAVAILABLE' }); },
    runTurn: async input => {
      if (input.phase !== 'association_coverage') return resolve(input);
      inputs.push(input);
      const answer = coverageAnswerFixture(input), result = answer.results[0];
      if (input.unavailableSources?.length) {
        result.status = 'source_insufficient'; result.reason = '历史原文缺失，保留复核';
        result.clueDispositions.forEach(item => { item.disposition = 'source_insufficient'; item.candidateIds = ['a']; });
      } else {
        result.status = 'needs_context'; result.reason = '需要核对旧季上下文';
        result.requestedContexts = [{ sourceKind: 'historical', sourceFingerprint: previous, episodeIndex: 1, sceneIndex: 1, candidateIds: ['a'] }];
      }
      return answer;
    } }));
  assert.ok(inputs.some(input => input.unavailableSources?.length));
});

test('review boundary: repairing one candidate retains unrelated source-insufficient obligations', async () => {
  const a = candidate('a', '甲'), b = candidate('b', '乙'), b2 = candidate('b2', '乙');
  let repaired = false;
  const output = await runParallelAssetMatching({ invocation: invocationFor([a, b]),
    repairCandidates: async () => { repaired = true; return { episodeCandidateResults: [{ candidates: [a, b2] }],
      changedCandidateIds: ['b2'], supersededCandidateIds: ['b'], lineageByCandidateId: { b2: ['b'] } }; },
    runTurn: async input => {
      if (input.phase === 'association_coverage') {
        const answer = coverageAnswerFixture(input);
        for (const item of answer.results[0].clueDispositions) if (item.candidateIds.includes('a')) {
          item.disposition = 'source_insufficient'; item.reason = '甲的身份指向缺少确认材料';
        }
        return answer;
      }
      const answer = resolve(input);
      for (const result of answer.results) {
        const task = input.cases.find(item => item.taskId === result.taskId);
        if (!repaired && task.candidates.some(row => row.candidateId === 'b')) {
          result.status = 'needs_context'; result.reason = '乙的候选缺漏，需要修订';
          result.candidateRepairRequests = [{ episodeIndex: 1, candidateIds: ['b'], reason: result.reason,
            clueIds: task.clues.filter(clue => clue.candidateIds.includes('b')).map(clue => clue.clueId) }];
        }
      }
      return answer;
    } });
  assert.equal(output.operations.find(op => op.candidateIds.includes('a')).decision, 'pending');
});

test('review boundary: resolution-level source insufficiency cannot become an automatic new identity', async () => {
  let resolutions = 0;
  const output = await runParallelAssetMatching({ invocation: invocationFor([candidate('a')]), runTurn: async input => {
    if (input.phase === 'association_coverage') return coverageAnswerFixture(input);
    resolutions++;
    const answer = resolve(input);
    answer.results[0].status = 'source_insufficient'; answer.results[0].reason = '原文不足，无法确认是否同人';
    if (input.retryFeedback?.length) answer.results[0].operations[0].decision = 'pending';
    return answer;
  } });
  assert.equal(resolutions, 2);
  assert.equal(output.operations[0].decision, 'pending');
});

test('review boundary: duplicate repair requests for one superseded candidate cannot crash the host', async () => {
  const b = candidate('b', '乙'), b2 = candidate('b2', '乙');
  let repaired = false;
  await assert.doesNotReject(runParallelAssetMatching({ invocation: invocationFor([b]),
    repairCandidates: async () => { repaired = true; return { episodeCandidateResults: [{ candidates: [b2] }],
      changedCandidateIds: ['b2'], supersededCandidateIds: ['b'], lineageByCandidateId: { b2: ['b'] } }; },
    runTurn: async input => {
      if (input.phase === 'association_coverage') return coverageAnswerFixture(input);
      const answer = resolve(input);
      if (!repaired) {
        const result = answer.results[0]; result.status = 'needs_context'; result.reason = '乙有多个缺漏';
        result.candidateRepairRequests = ['补身份事实', '补场次引用'].map(reason => ({
          episodeIndex: 1, candidateIds: ['b'], reason, clueIds: input.cases[0].clues.map(clue => clue.clueId) }));
      }
      return answer;
    } }));
});

test('review boundary: live compacted history source and evidence aliases restore before validation', async () => {
  const snapshot = { entities: [{ entityId: 'H', category: 'characters', name: '旧人', aliases: [] }],
    visuals: [{ entityId: 'H', visualId: 'V', version: 1, evidenceIds: ['old'] }],
    evidence: { old: { sourceFingerprint: previous, episodeIndex: 1, sceneIndex: 1, text: '旧人归来。' } } };
  let readRequest, resolutions = 0;
  const output = await runParallelAssetMatching({ invocation: invocationFor([candidate('a', '旧人')]), snapshot,
    readHistoricalContext: async request => { readRequest = request; return { sourceFingerprint: previous,
      episodeIndex: 1, sceneIndex: 1, sourceSpan: { startByte: 0, endByte: 9 }, text: '新旧同人。' }; },
    runTurn: async input => {
      if (input.phase === 'association_coverage') return coverageAnswerFixture(input);
      const wire = compactMatchingInput(input), answer = resolve(input), result = answer.results[0]; resolutions++;
      const [evidenceId, quote] = Object.entries(wire.historicalEvidence)[0];
      if (resolutions === 1) {
        result.status = 'needs_context'; result.reason = '扩展历史原文';
        result.requestedContexts = [{ sourceKind: 'historical', sourceFingerprint: quote.sourceFingerprint,
          episodeIndex: 1, sceneIndex: 1, candidateIds: ['a'] }];
      } else {
        assert.ok(wire.cases[0].additionalContext.some(context => context.text === '新旧同人。'));
        Object.assign(result.operations[0], { decision: 'reuse', entityId: 'H', visualId: 'V', visualVersion: 1,
          defaultAssessment: { status: 'default', reason: '原文默认造型', evidenceIds: [evidenceId], source: 'agent' } });
      }
      return answer;
    } });
  assert.equal(readRequest.sourceFingerprint, previous);
  assert.deepEqual(output.operations[0].defaultAssessment.evidenceIds, ['old']);
});

test('review boundary: a crash after candidate publication cannot roll back the consumed semantic wave', async () => {
  const b = candidate('b', '乙'), b2 = candidate('b2', '乙'), cache = new Map();
  let published = false, crash = true;
  const settings = {
    readCheckpoint: async key => structuredClone(cache.get(key) ?? null),
    writeCheckpoint: async (key, value) => {
      if (crash && published && key.endsWith('-stage') && value.wave === 1) {
        crash = false; throw new Error('crash after candidate publication');
      }
      cache.set(key, structuredClone(value));
    },
    repairCandidates: async () => { published = true; return { episodeCandidateResults: [{ candidates: [b2] }],
      changedCandidateIds: ['b2'], supersededCandidateIds: ['b'], lineageByCandidateId: { b2: ['b'] } }; },
    runTurn: async input => {
      if (input.phase === 'association_coverage') return coverageAnswerFixture(input);
      const answer = resolve(input);
      if (!published) {
        const result = answer.results[0]; result.status = 'needs_context'; result.reason = '乙的候选需要修订';
        result.candidateRepairRequests = [{ episodeIndex: 1, candidateIds: ['b'], reason: result.reason,
          clueIds: input.cases[0].clues.map(clue => clue.clueId) }];
      }
      return answer;
    }
  };
  await assert.rejects(runParallelAssetMatching({ ...settings, invocation: invocationFor([b]) }), /crash after candidate publication/);
  const output = await runParallelAssetMatching({ ...settings, invocation: invocationFor([b2]) });
  assert.equal(output.metrics.semanticWaves, 1);
  const stage = [...cache.entries()].find(([key]) => key.endsWith('-stage'))[1];
  assert.deepEqual(stage.failureFamilyIds.b2, ['b']);
});

test('review boundary: an event-only source-insufficient page must identify affected candidates', () => {
  const invocation = invocationFor([candidate('a')]);
  const output = { ...resolutionResultFixture('event'), status: 'source_insufficient', reason: '身份揭露没有足够依据',
    handledEventIds: ['reveal'], clueDispositions: [{ clueId: 'event-clue', disposition: 'no_association',
      reason: '无法确认', candidateIds: [] }] };
  assert.throws(() => validateResolutionResult(output, { invocation, members: [], kind: 'coverage', taskId: 'event',
    directoryIds: ['a'], currentDirectoryIds: ['a'], clueIds: ['event-clue'], focus: [],
    eventIds: ['reveal'], eventClueIds: ['event-clue'], input: { historicalEntities: [], historicalVisuals: [] } }));
});
