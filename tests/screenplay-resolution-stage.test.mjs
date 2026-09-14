import assert from 'node:assert/strict';
import test from 'node:test';
import { runParallelAssetMatching, buildRelatedMatchTasks } from '../src/server/screenplay-pipeline/parallel-asset-matching.mjs';
import { coveragePages, buildAssociationDirectory } from '../src/server/screenplay-pipeline/resolution-plan.mjs';
import { projectIdentityReviewCases } from '../src/server/screenplay-pipeline/identity-review-service.mjs';

const candidate = (id, name, text = '') => ({ candidateId: id, proposedName: name, category: 'characters', episodeIndex: 1,
  sourceFingerprint: 'a'.repeat(64), scriptSetting: '', keyEvidence: [], occurrenceFacts: [],
  entity: { localId: id, name, aliases: [], evidence: text ? [{ text, sceneIndex: 1,
    sourceSpan: { startByte: 0, endByte: Buffer.byteLength(text) } }] : [] } });
const invocationFor = candidates => ({ inputFingerprint: 'b'.repeat(64), sourceFingerprint: 'a'.repeat(64),
  rules: { fingerprint: 'c'.repeat(64) }, episodeCandidateResults: [{ candidates }] });
const result = taskId => ({ taskId, status: 'decided', reason: '', coverage: [], handledEventIds: [], operations: [], associations: [], requestedContexts: [] });
const cover = input => ({ results: [{ ...result(input.taskId), coverage: input.focus.map(item => ({
  candidateId: item.candidateId, handledClueIds: item.clueIds })), handledEventIds: (input.events ?? []).map(event => event.eventId) }] });
const resolve = input => ({ results: input.cases.map(item => ({ ...result(item.taskId),
  operations: item.candidates.map(candidate => ({ type: 'group', category: candidate.category,
    candidateIds: [candidate.candidateId], referenceCandidateId: candidate.candidateId, identityCandidateId: candidate.candidateId,
    decision: 'new', entityId: '', visualId: '', visualVersion: 0, reviewReasons: [] })) })) });

test('a final external comparison becomes one local review note, preserves decisions and never restarts grouping', async () => {
  const text = '小明出现。'; const document = { sourceFingerprint: 'a'.repeat(64), normalizedText: text,
    episodes: [{ episodeIndex: 1, scenes: [{ sceneIndex: 1, sourceSpan: { startByte: 0, endByte: Buffer.byteLength(text) } }] }] };
  const records = new Map(); let finalCalls = 0, calls = 0;
  const options = { invocation: invocationFor([candidate('a', '小明'), candidate('b', '小红'), candidate('c', '小蓝')]), document,
    readCheckpoint: async key => structuredClone(records.get(key) ?? null),
    writeCheckpoint: async (key, value) => { records.set(key, structuredClone(value)); },
    runTurn: async input => {
      calls++;
      if (input.phase === 'association_coverage') return cover(input);
      const answer = resolve(input);
      for (const item of input.cases) {
        if (!item.candidates.some(candidate => candidate.candidateId === 'a')) continue;
        const output = answer.results.find(result => result.taskId === item.taskId);
        if (item.finalReview) {
          finalCalls++; output.reviewCandidateIds = [];
          output.reason = '本组身份保留，组外另一人的联系仍需核对';
          output.associations.push({ leftCandidateId: 'a', rightCandidateId: 'b', clueIds: [], reason: '两人关系是否影响身份归并尚不明确' });
        } else {
          output.status = 'needs_context'; output.reason = '需要原场次';
          output.requestedContexts = [{ episodeIndex: 1, sceneIndex: 1, candidateIds: ['a'] }];
          output.operations[0].decision = 'pending';
        }
      }
      return answer;
    } };
  const output = await runParallelAssetMatching(options);
  assert.equal(finalCalls, 1);
  assert.equal(output.operations.length, 3);
  const a = output.operations.find(op => op.candidateIds.includes('a'));
  assert.equal(a.decision, 'new', 'retain the model decision, not a fabricated pending operation');
  assert.deepEqual(a.reviewReasons, ['identity']);
  assert.match(a.reviewRationale, /小红.*b/);
  assert.ok(output.operations.filter(op => !op.candidateIds.includes('a')).every(op => !op.reviewReasons.length));
  const review = projectIdentityReviewCases({ groups: output.operations.map((op, index) => ({ ...op,
    groupId: `group-${index}`, identity: { decision: op.decision } })) }, new Map(options.invocation.episodeCandidateResults[0].candidates
      .map(candidate => [candidate.candidateId, candidate]))).filter(item => item.conflictTypes.length);
  assert.equal(review.length, 1);
  assert.deepEqual(review[0].candidateIds, ['a']);
  assert.match(review[0].reviewRationale, /小红.*b/);
  const count = calls;
  assert.deepEqual((await runParallelAssetMatching(options)).operations, output.operations);
  assert.equal(calls, count);
});

test('unrelated identities remain separate cases while a physical request may carry both', async () => {
  const candidates = [candidate('a', '小明'), candidate('b', '小红')];
  assert.equal(buildRelatedMatchTasks(candidates).length, 2);
  const calls = [], progress = [];
  const output = await runParallelAssetMatching({ invocation: invocationFor(candidates), onProgress: value => { progress.push(value.matching); }, runTurn: async input => {
    calls.push(input);
    return input.phase === 'association_coverage' ? cover(input) : resolve(input);
  } });
  assert.equal(calls.length, 2); assert.equal(calls[1].cases.length, 2);
  assert.ok(calls[1].cases.every(item => item.candidates.length === 1));
  assert.equal(output.operations.length, 2);
  assert.ok(progress.some(value => value.stage === 'coverage' && value.completedTasks === value.totalTasks));
  assert.ok(progress.some(value => value.stage === 'resolution' && value.totalTasks === 2 && value.completedTasks === 2));
  assert.equal(progress.at(-1).stage, 'finalizing');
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

test('event pages retain the global directory and cover every event even when it shares no candidate quote', () => {
  const index = buildAssociationDirectory([candidate('a', '陈平')], {}, Array.from({ length: 5 }, (_, i) => ({
    eventId: `event-${i}`, episodeIndex: i + 2, sourceFingerprint: 'source', summary: '揭露', participants: [],
    evidence: [{ text: '身份线索。'.repeat(30), sceneIndex: i + 2, sourceSpan: { startByte: i * 1000, endByte: i * 1000 + 450 } }]
  })));
  const pages = coveragePages(index, undefined, 500);
  assert.equal(pages.flatMap(page => page.events).length, 5);
  assert.ok(pages.some(page => !page.focus.length));
  assert.ok(pages.every(page => page.directory.length === 1));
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

test('focal pages always retain the entire short directory without a candidate-count cap', () => {
  const candidates = Array.from({ length: 90 }, (_, i) => candidate(`id${i}`, `人物${i}`, `线索${i}`));
  const pages = coveragePages(buildAssociationDirectory(candidates), undefined, 1000);
  assert.equal(pages.flatMap(page => page.focus).length, candidates.length);
  assert.ok(pages.every(page => page.directory.length === candidates.length));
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
      target.requestedContexts = [{ episodeIndex: 1, sceneIndex: 2, candidateIds: ['c'] }];
      target.operations[0].decision = 'pending';
    }
    return answer;
  } });
  assert.ok(comparisons.flat().includes('a,b'));
  assert.ok(comparisons.flat().includes('a,b,c'), 'A/B must be reconsidered alongside the C/B counterexample');
  assert.equal(output.metrics.semanticWaves, 1);
  assert.equal(output.operations.length, 3);
});

test('same-material semantic requests receive one final source review and only the uncertain asset needs human review', async () => {
  const text = '小明出现。'; const document = { sourceFingerprint: 'a'.repeat(64), normalizedText: text,
    episodes: [{ episodeIndex: 1, scenes: [{ sceneIndex: 1, sourceSpan: { startByte: 0, endByte: Buffer.byteLength(text) } }] }] };
  let calls = 0;
  const output = await runParallelAssetMatching({ invocation: invocationFor([candidate('a', '小明'), candidate('b', '小红')]), document,
    runTurn: async input => {
      if (input.phase === 'association_coverage') return cover(input);
      calls++; const answer = resolve(input), item = answer.results.find(result => result.operations.some(op => op.candidateIds.includes('a')));
      if (!item) return answer;
      const sourceCase = input.cases.find(item => item.candidates.some(candidate => candidate.candidateId === 'a'));
      if (sourceCase.finalReview) {
        item.status = 'source_insufficient'; item.reason = '完整相关原文仍未说明身份差异，请人工确认小明。';
        item.reviewCandidateIds = ['a']; item.operations[0].decision = 'pending';
        assert.ok(sourceCase.clues.some(clue => clue.text.includes(text)));
        return answer;
      }
      item.status = 'needs_context'; item.reason = '需要原场次';
      item.requestedContexts = [{ episodeIndex: 1, sceneIndex: 1, candidateIds: ['a'] }]; item.operations[0].decision = 'pending';
      return answer;
    }
  });
  assert.equal(output.operations.filter(op => op.decision === 'pending').length, 1);
  assert.equal(output.operations.find(op => op.candidateIds.includes('b')).decision, 'new');
  assert.equal(calls, 3, 'two ordinary answers and one final review, with no automatic semantic loop');
});

test('coverage that still needs source after two waves reaches identity decisions and remains replayable', async () => {
  const text = '第一场。第二场。第三场。';
  const document = { sourceFingerprint: 'a'.repeat(64), normalizedText: text,
    episodes: [{ episodeIndex: 1, scenes: [1, 2, 3].map((sceneIndex, i) => ({ sceneIndex,
      sourceSpan: { startByte: i * 12, endByte: (i + 1) * 12 } })) }] };
  const records = new Map(), calls = [];
  const options = { invocation: invocationFor([candidate('a', '小明'), candidate('b', '小红')]), document,
    readCheckpoint: async key => structuredClone(records.get(key) ?? null),
    writeCheckpoint: async (key, value) => { records.set(key, structuredClone(value)); },
    runTurn: async input => {
      calls.push(input.phase);
      if (input.phase === 'identity_resolution') return resolve(input);
      const answer = cover(input), item = answer.results[0];
      if (input.finalReview) { item.reviewCandidateIds = []; return answer; }
      const sceneIndex = Math.min(3, calls.filter(phase => phase === 'association_coverage').length);
      item.status = 'needs_context'; item.reason = '需要确认小明的前后指代';
      item.requestedContexts = [{ episodeIndex: 1, sceneIndex, candidateIds: ['a'] }];
      return answer;
    } };
  const output = await runParallelAssetMatching(options);
  assert.equal(output.operations.length, 2);
  assert.ok(calls.includes('identity_resolution'));
  const count = calls.length;
  assert.deepEqual((await runParallelAssetMatching(options)).operations, output.operations);
  assert.equal(calls.length, count, 'completed source reviews and identity decisions must replay without model calls');
});

test('an event-only residual question reaches the precise asset and survives a crash before final commit', async () => {
  const text = '第一场。第二场。第三场。';
  const document = { sourceFingerprint: 'a'.repeat(64), normalizedText: text,
    episodes: [1, 2, 3].map((episodeIndex, i) => ({ episodeIndex, scenes: [{ sceneIndex: episodeIndex,
      sourceSpan: { startByte: i * 12, endByte: (i + 1) * 12 } }] })) };
  const invocation = invocationFor([candidate('a', '小明'), candidate('b', '小红')]);
  invocation.episodeCandidateResults.push({ candidates: [], checkpoints: [{ category: 'narrative', narrativeEvents: [{
    eventId: 'unidentified', episodeIndex: 3, sourceFingerprint: invocation.sourceFingerprint, summary: '指代不明',
    participants: [], evidence: [{ text: '第三场。', sceneIndex: 3, sourceSpan: { startByte: 24, endByte: 36 } }] }] }] });
  const records = new Map(); let asks = 0, finalCalls = 0, identityCalls = 0, crash = true;
  const options = { invocation, document, readCheckpoint: async key => structuredClone(records.get(key) ?? null),
    writeCheckpoint: async (key, value) => {
      if (value?.completed && crash) { crash = false; throw new Error('crash before final commit'); }
      records.set(key, structuredClone(value));
    }, runTurn: async input => {
      if (input.phase === 'association_coverage') {
        const answer = cover(input), target = answer.results[0];
        if (!input.events.length) return answer;
        if (input.finalReview) {
          finalCalls++;
          assert.ok(input.clues.some(clue => clue.text === '第二场。'));
          assert.ok(input.clues.some(clue => clue.text === '第三场。'));
          Object.assign(target, { status: 'source_insufficient', reason: '小明的指代仍不明确', reviewCandidateIds: ['a'] });
        } else {
          asks++;
          Object.assign(target, { status: 'needs_context', reason: '申请前集资料', requestedContexts: [{
            episodeIndex: Math.min(asks, 2), sceneIndex: Math.min(asks, 2), candidateIds: ['a'] }] });
        }
        return answer;
      }
      identityCalls++;
      const answer = resolve(input);
      for (const item of input.cases) {
        const target = answer.results.find(result => result.taskId === item.taskId);
        if (item.candidates.some(candidate => candidate.candidateId === 'a')) {
          assert.deepEqual(item.reviewHints[0].candidateIds, ['a']);
          assert.ok(item.reviewHints[0].clues.some(clue => clue.text === '第二场。'));
          target.status = 'source_insufficient'; target.reason = '核对前后集，只有小明的指代缺少依据。';
          target.operations[0].decision = 'pending';
        } else assert.equal(item.reviewHints, undefined);
      }
      return answer;
    } };
  await assert.rejects(runParallelAssetMatching(options), /crash before final commit/);
  const callsBefore = { finalCalls, identityCalls };
  const output = await runParallelAssetMatching(options);
  assert.deepEqual({ finalCalls, identityCalls }, callsBefore);
  assert.equal(finalCalls, 1);
  assert.equal(output.operations.filter(op => op.decision === 'pending').length, 1);
  assert.match(output.operations.find(op => op.decision === 'pending').reviewRationale, /只有小明/);
  assert.equal(output.operations.find(op => op.candidateIds.includes('b')).decision, 'new');
});

test('a final answer cannot call all assets decided while leaving a review candidate unaccounted for', async () => {
  const text = '小明出现。'; const document = { sourceFingerprint: 'a'.repeat(64), normalizedText: text,
    episodes: [{ episodeIndex: 1, scenes: [{ sceneIndex: 1, sourceSpan: { startByte: 0, endByte: Buffer.byteLength(text) } }] }] };
  let finalCalls = 0;
  await assert.rejects(runParallelAssetMatching({ invocation: invocationFor([candidate('a', '小明')]), document,
    runTurn: async input => {
      if (input.phase === 'association_coverage') return cover(input);
      const answer = resolve(input), item = answer.results[0];
      item.status = 'source_insufficient'; item.reason = '身份尚不明确';
      if (input.cases[0].finalReview) { finalCalls++; item.reviewCandidateIds = ['a']; return answer; }
      item.status = 'needs_context'; item.requestedContexts = [{ episodeIndex: 1, sceneIndex: 1, candidateIds: ['a'] }];
      item.operations[0].decision = 'pending'; return answer;
    } }), { retriesExhausted: true, failureCode: 'MATCHING_TASK_OUTPUT_INVALID' });
  assert.equal(finalCalls, 1);
});
