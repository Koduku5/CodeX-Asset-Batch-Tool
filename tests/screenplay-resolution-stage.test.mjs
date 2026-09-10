import assert from 'node:assert/strict';
import test from 'node:test';
import { runParallelAssetMatching, buildRelatedMatchTasks } from '../src/server/screenplay-pipeline/parallel-asset-matching.mjs';
import { coveragePages, buildAssociationDirectory } from '../src/server/screenplay-pipeline/resolution-plan.mjs';
import { resolutionResultFixture, coverageAnswerFixture, defaultAssessmentFixture } from './fixtures/screenplay-resolution.mjs';

const candidate = (id, name, text = '') => ({ candidateId: id, proposedName: name, category: 'characters', episodeIndex: 1,
  sourceFingerprint: 'a'.repeat(64), scriptSetting: '', keyEvidence: [], occurrenceFacts: [],
  entity: { localId: id, name, aliases: [], evidence: text ? [{ text, sceneIndex: 1,
    sourceSpan: { startByte: 0, endByte: Buffer.byteLength(text) } }] : [] } });
const invocationFor = candidates => ({ inputFingerprint: 'b'.repeat(64), sourceFingerprint: 'a'.repeat(64),
  rules: { fingerprint: 'c'.repeat(64) }, episodeCandidateResults: [{ candidates }] });
const result = resolutionResultFixture;
const cover = coverageAnswerFixture;
const resolve = input => ({ results: input.cases.map(item => ({ ...result(item.taskId),
  operations: item.candidates.map(candidate => ({ type: 'group', category: candidate.category,
    candidateIds: [candidate.candidateId], referenceCandidateId: candidate.candidateId, identityCandidateId: candidate.candidateId,
    decision: 'new', entityId: '', visualId: '', visualVersion: 0, reviewReasons: [], defaultAssessment: defaultAssessmentFixture() })) })) });

test('unrelated identities remain separate cases while a physical request may carry both', async () => {
  const candidates = [candidate('a', '小明'), candidate('b', '小红')];
  assert.equal(buildRelatedMatchTasks(candidates).length, 2);
  const calls = [];
  const output = await runParallelAssetMatching({ invocation: invocationFor(candidates), runTurn: async input => {
    calls.push(input);
    return input.phase === 'association_coverage' ? cover(input) : resolve(input);
  } });
  assert.equal(calls.length, 2); assert.equal(calls[1].cases.length, 2);
  assert.ok(calls[1].cases.every(item => item.candidates.length === 1));
  assert.equal(output.operations.length, 2);
});

test('global coverage can recall identities with no shared name and records every identity clue', async () => {
  const candidates = [candidate('mask', '黑衣人', '他摘下面具，露出那张熟悉的脸。'), candidate('name', '小明')];
  let compared;
  const output = await runParallelAssetMatching({ invocation: invocationFor(candidates), runTurn: async input => {
    if (input.phase === 'association_coverage') {
      const answer = cover(input);
      answer.results[0].associations.push({ leftCandidateId: 'mask', rightCandidateId: 'name', clueIds: [input.clues[0].clueId], reason: '需要核对揭露身份' });
      return answer;
    }
    compared = input.cases;
    const answer = resolve(input), operations = answer.results[0].operations;
    operations[0].candidateIds.push('name'); operations.splice(1);
    return answer;
  } });
  assert.equal(compared.length, 1); assert.equal(compared[0].candidates.length, 2);
  assert.equal(output.operations.length, 1);
});

test('global coverage can retrieve a differently named historical identity without a host name match', async () => {
  const snapshot = { entities: [{ entityId: 'person-previous', name: '陈平', category: 'characters', aliases: [] }],
    visuals: [{ entityId: 'person-previous', visualId: 'visual-previous', version: 1, evidenceIds: ['old-proof'] }],
    evidence: { 'old-proof': { text: '陈平脸上的旧伤。' } } };
  let historicalId;
  const output = await runParallelAssetMatching({ invocation: invocationFor([candidate('mask', '蒙面客', '露出的半张脸有那道旧伤。')]),
    snapshot, runTurn: async input => {
      if (input.phase === 'association_coverage') {
        const historical = input.directory.find(item => item.entityId === 'person-previous');
        assert.ok(historical, 'coverage must be able to see the historical name even with no local text match');
        historicalId = historical.candidateId;
        const answer = cover(input);
        answer.results[0].associations = [{ leftCandidateId: 'mask', rightCandidateId: historicalId,
          clueIds: input.focus[0].clueIds, reason: '旧伤线索需要和上一季陈平的来源比较' }];
        return answer;
      }
      const item = input.cases[0];
      assert.equal(item.historicalEntities[0].entityId, 'person-previous');
      assert.ok(input.historicalEvidence['old-proof']);
      const answer = resolve(input);
      Object.assign(answer.results[0].operations[0], { decision: 'reuse', entityId: 'person-previous',
        visualId: 'visual-previous', visualVersion: 1 });
      return answer;
    } });
  assert.equal(output.operations[0].decision, 'reuse');
  assert.deepEqual(output.operations[0].candidateIds, ['mask']);
});

test('shared historical identity is one comparison dependency, and a new historical edge is semantic progress', async () => {
  const snapshot = { entities: [{ entityId: 'H', name: '旧名', category: 'characters', aliases: [] }], visuals: [], evidence: {} };
  let covers = 0, compared = 0;
  await runParallelAssetMatching({ invocation: invocationFor([candidate('a', '蒙面客'), candidate('b', '白衣人')]), snapshot,
    runTurn: async input => {
      if (input.phase === 'association_coverage') {
        const answer = cover(input); covers++;
        answer.results[0].associations = ['a', 'b'].map(id => ({ leftCandidateId: id, rightCandidateId: 'history:H', clueIds: [], reason: '请求历史身份资料' }));
        if (covers === 1) Object.assign(answer.results[0], { status: 'needs_context', reason: '需要比较历史资料' });
        return answer;
      }
      compared++;
      assert.equal(input.cases.length, 1); assert.equal(input.cases[0].candidates.length, 2);
      return resolve(input);
    } });
  assert.equal(covers, 1); assert.equal(compared, 1);
});

test('two outputs cannot publish the same historical visual twice', async () => {
  const snapshot = { entities: [{ entityId: 'H', name: '旧名', category: 'characters', aliases: [] }],
    visuals: [{ entityId: 'H', visualId: 'V', version: 1, evidenceIds: [] }], evidence: {} };
  let resolutions = 0;
  await assert.rejects(runParallelAssetMatching({ invocation: invocationFor([candidate('a', '蒙面客'), candidate('b', '白衣人')]), snapshot,
    runTurn: async input => {
      if (input.phase === 'association_coverage') {
        const answer = cover(input);
        answer.results[0].associations = ['a', 'b'].map(id => ({ leftCandidateId: id, rightCandidateId: 'history:H', clueIds: [], reason: '对照历史人物' }));
        return answer;
      }
      resolutions++;
      const answer = resolve(input);
      for (const op of answer.results[0].operations) Object.assign(op, { identityCandidateId: 'a', entityId: 'H',
        visualId: 'V', visualVersion: 1, decision: 'reuse' });
      return answer;
    } }), { failureCode: 'SERIES_VISUAL_INVALID', retriesExhausted: true });
  assert.equal(resolutions, 6);
});

test('opposite evidence on separate event pages both survives into its comparison', async () => {
  const invocation = invocationFor([candidate('a', '蒙面客'), candidate('b', '陈平')]);
  const quotes = ['蒙面客就是陈平。', '蒙面客不是陈平。'].map(text => text + '原文上下文。'.repeat(3000));
  invocation.episodeCandidateResults.push({ candidates: [], checkpoints: [{ category: 'narrative', narrativeEvents: quotes.map((text, i) => ({
    eventId: `reveal-${i}`, episodeIndex: i + 6, sourceFingerprint: invocation.sourceFingerprint, summary: '身份正反信息', participants: [],
    evidence: [{ text, sceneIndex: 1, sourceSpan: { startByte: 0, endByte: Buffer.byteLength(text) } }] })) }] });
  let eventPages = 0, comparisons = 0, interrupted = false;
  const cache = new Map();
  const options = { invocation,
    readCheckpoint: async key => structuredClone(cache.get(key) ?? null),
    writeCheckpoint: async (key, value) => {
      if (value?.completed && !interrupted) { interrupted = true; throw new Error('crash before stage commit'); }
      cache.set(key, structuredClone(value));
    }, runTurn: async input => {
    if (input.phase === 'association_coverage') {
      const answer = cover(input);
      if (input.events.length) {
        eventPages++;
        answer.results[0].associations = input.events.map(event => ({ leftCandidateId: 'a', rightCandidateId: 'b',
          clueIds: event.clueIds, reason: event.eventId }));
      }
      return answer;
    }
    comparisons++;
    assert.ok(quotes.every(text => input.cases[0].clues.some(clue => clue.text === text)));
    return resolve(input);
  } };
  await assert.rejects(runParallelAssetMatching(options), /crash before stage commit/);
  await runParallelAssetMatching(options);
  assert.equal(eventPages, 2);
  assert.equal(comparisons, 1, 'replaying multiple reasons for one edge must not invalidate its existing decision');
});

test('relationship quotations do not mechanically connect a cast into one identity problem', () => {
  const candidates = [candidate('a', '小明', '小明的母亲是小红。'),
    candidate('b', '小红', '小红的同事是小蓝。'), candidate('c', '小蓝')];
  assert.equal(buildRelatedMatchTasks(candidates).length, 3);
  // The coverage model can still explicitly request comparison from these retained clues.
  const index = buildAssociationDirectory(candidates);
  assert.ok(index.clues.some(clue => clue.text === '小明的母亲是小红。'));
  assert.equal(buildRelatedMatchTasks(candidates, null, [], [{ leftCandidateId: 'a', rightCandidateId: 'b' }]).length, 2);
});

test('a later narrative-only identity revelation enters coverage and its original quote reaches the comparison', async () => {
  const candidates = [candidate('mask', '蒙面人'), candidate('name', '陈平')];
  const invocation = invocationFor(candidates);
  const quote = { text: '她说：那个蒙面人其实是陈平。', sceneIndex: 8,
    sourceSpan: { startByte: 1000, endByte: 1045 } };
  invocation.episodeCandidateResults.push({ candidates: [], checkpoints: [{ category: 'narrative', narrativeEvents: [{
    eventId: 'late-reveal', episodeIndex: 6, sourceFingerprint: invocation.sourceFingerprint,
    summary: '身份揭晓', participants: [], evidence: [quote] }] }] });
  let compared;
  await runParallelAssetMatching({ invocation, runTurn: async input => {
    if (input.phase === 'association_coverage') {
      assert.deepEqual(input.events.map(event => event.eventId), ['late-reveal']);
      const answer = cover(input);
      answer.results[0].associations = [{ leftCandidateId: 'mask', rightCandidateId: 'name',
        clueIds: input.events[0].clueIds, reason: '后集对白揭露前集身份，需核对' }];
      return answer;
    }
    compared = input.cases;
    return resolve(input);
  } });
  assert.equal(compared.length, 1);
  assert.ok(compared[0].clues.some(clue => clue.text === quote.text && clue.episodeIndex === 6));
});

test('name-only retrieval edges are allowed without manufacturing source evidence', async () => {
  let compared;
  await runParallelAssetMatching({ invocation: invocationFor([candidate('a', '悬崖破木棚'), candidate('b', '悬崖边木棚')]),
    runTurn: async input => {
      if (input.phase === 'association_coverage') {
        const answer = cover(input);
        answer.results[0].associations = [{ leftCandidateId: 'a', rightCandidateId: 'b', clueIds: [], reason: '名称近似，仅为检索比较' }];
        return answer;
      }
      compared = input.cases;
      return resolve(input);
    } });
  assert.equal(compared.length, 1);
  assert.equal(compared[0].clues.length, 0);
});

test('event pages cover every event without sending unrelated directory entries', () => {
  const index = buildAssociationDirectory([candidate('a', '陈平')], {}, Array.from({ length: 5 }, (_, i) => ({
    eventId: `event-${i}`, episodeIndex: i + 2, sourceFingerprint: 'source', summary: '揭露', participants: [],
    evidence: [{ text: '身份线索。'.repeat(30), sceneIndex: i + 2, sourceSpan: { startByte: i * 1000, endByte: i * 1000 + 450 } }]
  })));
  const pages = coveragePages(index, undefined, 500);
  assert.equal(pages.flatMap(page => page.events).length, 5);
  assert.ok(pages.some(page => !page.focus.length));
  assert.ok(pages.every(page => page.directory.every(entry => entry.candidateId === 'a')));
});

test('event evidence references remain stable when new candidate and event context arrives', () => {
  const candidates = [candidate('a', '陈平')];
  const events = [{ eventId: 'reveal', episodeIndex: 2, summary: '揭露', participants: [],
    evidence: [{ text: '蒙面人是陈平。', sceneIndex: 2, sourceSpan: { startByte: 30, endByte: 51 } }] }];
  const before = buildAssociationDirectory(candidates, {}, events);
  const context = { episodeIndex: 2, sceneIndex: 3, text: '她更正：刚才是在开玩笑。' };
  const after = buildAssociationDirectory(candidates, { a: [context] }, events, { reveal: [context] });
  const id = before.events[0].clueIds[0];
  assert.equal(after.clues.find(clue => clue.clueId === id).text, '蒙面人是陈平。');
  const eventPage = coveragePages(after, [], 100, ['reveal'])[0];
  assert.equal(eventPage.focus.length, 0);
  assert.ok(eventPage.clues.some(clue => clue.text === context.text));
  assert.ok(eventPage.clues.some(clue => clue.text === '蒙面人是陈平。'));
});

test('coverage omission cannot silently finish or start downstream comparisons', async () => {
  let attempts = 0;
  await assert.rejects(runParallelAssetMatching({ invocation: invocationFor([candidate('a', '小明')]), runTurn: async input => {
    assert.equal(input.phase, 'association_coverage'); attempts++;
    return { results: [{ ...result(input.taskId), coverage: [] }] };
  } }), { retriesExhausted: true });
  assert.equal(attempts, 6);
});

test('focal pages cover every candidate and material is scoped to retrieved comparisons', () => {
  const candidates = Array.from({ length: 90 }, (_, i) => candidate(`id${i}`, `人物${i}`, `线索${i}`));
  candidates.forEach((item, index) => {
    const quote = item.entity.evidence[0];
    quote.sourceSpan = { startByte: index * 100, endByte: index * 100 + Buffer.byteLength(quote.text) };
  });
  const pages = coveragePages(buildAssociationDirectory(candidates), undefined, 1000);
  assert.equal(pages.flatMap(page => page.focus).length, candidates.length);
  assert.ok(pages.every(page => page.focus.every(focus => page.directory.some(entry => entry.candidateId === focus.candidateId))));
});

test('changing selected effort invalidates model answers while replay at the same configuration is cached', async () => {
  const records = new Map(); let calls = 0;
  const run = reasoningEffort => runParallelAssetMatching({ invocation: invocationFor([candidate('a', '小明')]),
    runtimeConfig: { model: 'gpt-6-astra', reasoningEffort },
    readCheckpoint: async key => structuredClone(records.get(key) ?? null),
    writeCheckpoint: async (key, value) => { records.set(key, structuredClone(value)); },
    runTurn: async input => { calls++; assert.equal(input.runtimeConfig.reasoningEffort, reasoningEffort);
      return input.phase === 'association_coverage' ? cover(input) : resolve(input); }
  });
  await run('low'); assert.equal(calls, 2);
  await run('low'); assert.equal(calls, 2);
  await run('medium'); assert.equal(calls, 4);
});

test('a later counterexample expands and invalidates the whole earlier comparison scope', async () => {
  const text = '小明与小明同名。\n面具后的人不是小明。';
  const boundary = Buffer.byteLength('小明与小明同名。\n');
  const document = { sourceFingerprint: 'a'.repeat(64), normalizedText: text,
    episodes: [{ episodeIndex: 1, scenes: [{ sceneIndex: 1, sourceSpan: { startByte: 0, endByte: boundary } },
      { sceneIndex: 2, sourceSpan: { startByte: boundary, endByte: Buffer.byteLength(text) } }] }] };
  const candidates = [candidate('a', '小明'), candidate('b', '小明'), candidate('c', '面具人')];
  const comparisons = [];
  const output = await runParallelAssetMatching({ invocation: invocationFor(candidates), document, runTurn: async input => {
    if (input.phase === 'association_coverage') {
      const answer = cover(input);
      const counter = input.clues.find(clue => clue.sceneIndex === 2);
      if (counter) answer.results[0].associations.push({ leftCandidateId: 'c', rightCandidateId: 'b',
        clueIds: [counter.clueId], reason: '新增身份反证需要共同核对' });
      return answer;
    }
    comparisons.push(input.cases.map(item => item.candidates.map(candidate => candidate.candidateId).sort().join(',')));
    const answer = resolve(input);
    for (const item of input.cases) if (item.candidates.length === 1 && item.candidates[0].candidateId === 'c') {
      const target = answer.results.find(result => result.taskId === item.taskId);
      target.status = 'needs_context'; target.reason = '需要揭面场次';
      target.requestedContexts = [{ sourceKind: 'current', sourceFingerprint: document.sourceFingerprint, episodeIndex: 1, sceneIndex: 2, candidateIds: ['c'] }];
      target.operations[0].decision = 'pending';
    }
    return answer;
  } });
  assert.ok(comparisons.flat().includes('a,b'));
  assert.ok(comparisons.flat().includes('a,b,c'), 'A/B must be reconsidered alongside the C/B counterexample');
  assert.equal(output.metrics.semanticWaves, 1);
  assert.equal(output.operations.length, 3);
});

test('same-material semantic requests stop instead of becoming six execution retries or an accepted ambiguity', async () => {
  const text = '小明出现。'; const document = { sourceFingerprint: 'a'.repeat(64), normalizedText: text,
    episodes: [{ episodeIndex: 1, scenes: [{ sceneIndex: 1, sourceSpan: { startByte: 0, endByte: Buffer.byteLength(text) } }] }] };
  let calls = 0;
  await assert.rejects(runParallelAssetMatching({ invocation: invocationFor([candidate('a', '小明')]), document,
    runTurn: async input => {
      if (input.phase === 'association_coverage') return cover(input);
      calls++; const answer = resolve(input), item = answer.results[0];
      item.status = 'needs_context'; item.reason = '需要原场次';
      item.requestedContexts = [{ sourceKind: 'current', sourceFingerprint: document.sourceFingerprint, episodeIndex: 1, sceneIndex: 1, candidateIds: ['a'] }]; item.operations[0].decision = 'pending';
      return answer;
    }
  }), { code: 'MATCHING_SEMANTIC_NO_PROGRESS', retriesExhausted: true });
  assert.equal(calls, 2);
});
