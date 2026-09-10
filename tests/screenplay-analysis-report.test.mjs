import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildAnalysisReport, collectAnalysisOwnership, summarizeOwnedSessions, compareFrozenCandidateEncoders,
  runAnalysisReportCli } from '../tools/screenplay-analysis-report.mjs';
import { createScreenplayRecallAcceptanceCases, createSyntheticEncoderScaleSnapshots } from '../tools/test-fixtures/screenplay-recall-acceptance.mjs';
import { buildAssociationDirectory, coveragePages, compactCoverageInput } from '../src/server/screenplay-pipeline/resolution-plan.mjs';

const usage = (input, output) => ({ input_tokens: input, output_tokens: output, total_tokens: input + output, cached_input_tokens: 0 });
const meta = id => ({ type: 'session_meta', timestamp: '2026-09-10T01:00:00Z', payload: { id } });
const event = (second, type, properties = {}) => ({ type: 'event_msg', timestamp: `2026-09-10T01:00:${String(second).padStart(2, '0')}Z`, payload: { type, ...properties } });
const start = (second, turn_id) => event(second, 'task_started', { turn_id });
const end = (second, turn_id) => event(second, 'task_complete', { turn_id });
const count = (second, value) => event(second, 'token_count', { info: { total_token_usage: value } });
const invocation = (threadId, turnId) => ({ threadId, turnId, phase: 'extraction', role: 'child', status: 'completed' });

test('one final cumulative usage per exclusively owned thread, including several owned turns and duplicate rollout files', () => {
  const rows = [meta('thread'), start(1, 'a'), count(2, usage(100, 10)), end(3, 'a'),
    start(4, 'b'), count(5, usage(140, 20)), end(6, 'b')];
  const result = summarizeOwnedSessions([{ path: 'one.jsonl', rows }, { path: 'duplicate.jsonl', rows }], [invocation('thread', 'a'), invocation('thread', 'b')]);
  assert.equal(result.usage.values.total_tokens, 160);
  assert.equal(result.usage.availability, 'complete');
  assert.equal(result.sessions[0].method, 'one_final_cumulative_total_for_exclusively_owned_thread');
});

test('a shared thread attributes only exact owned-turn cumulative differences, not earlier or later runs', () => {
  const rows = [meta('shared'), start(1, 'old'), count(2, usage(100, 10)), end(3, 'old'),
    start(4, 'owned'), count(5, usage(150, 20)), end(6, 'owned'),
    start(7, 'later'), count(8, usage(900, 100)), end(9, 'later')];
  const result = summarizeOwnedSessions([{ path: 'shared.jsonl', rows }], [invocation('shared', 'owned')]);
  assert.deepEqual(result.usage.values, usage(50, 10));
  assert.equal(result.sessions[0].method, 'differences_of_cumulative_totals_for_exact_owned_turns');
  assert.deepEqual(result.sessions[0].observedForeignTurns, ['old', 'later']);
});

test('missing usage or an absent owned turn is unavailable rather than zero or a whole-thread estimate', () => {
  const result = summarizeOwnedSessions([{ path: 'thread.jsonl', rows: [meta('thread'), start(1, 'other'), count(2, usage(100, 0)), end(3, 'other')] }],
    [invocation('thread', 'missing')]);
  assert.equal(result.usage.availability, 'unavailable');
  assert.equal(result.usage.values, null);
  assert.equal(result.sessions[0].turns[0].availability, 'unavailable');
});

test('unrelated sessions with matching timestamps are excluded and partial observations stay partial', () => {
  const report = buildAnalysisReport({ documents: [{ path: 'manifest.json', explicit: true,
    value: { invocations: [invocation('owned', 'a'), invocation('missing', 'b')] } }],
    sessionFiles: [
      { path: 'owned.jsonl', rows: [meta('owned'), start(1, 'a'), count(2, usage(20, 2)), end(3, 'a')] },
      { path: 'unrelated.jsonl', rows: [meta('unrelated'), start(1, 'x'), count(2, usage(9999, 9999)), end(3, 'x')] }
    ] });
  assert.equal(report.physicalInvocationCount, 2);
  assert.equal(report.usage.values.total_tokens, 22);
  assert.equal(report.usage.availability, 'partial');
  assert.equal(report.sessions.some(session => session.threadId === 'unrelated'), false);
  assert.equal(report.cacheObservations.availability, 'unavailable');
});

test('run fences bind prepared, dispatched, completed, unknown, failure and explicit cache observations separately', () => {
  const fence = { runId: 'wanted', executionId: 'exec', fenceEpoch: 1 };
  const request = (name, extra, runFence = fence) => ({ path: `${name}.json`, value: { tasks: [{ taskId: name }],
    binding: { runFence }, settled: false, pending: { phase: 'preparing', threadId: null, turnId: null }, ...extra } });
  const documents = [
    request('prepared', {}), request('running', { pending: { phase: 'running', threadId: 't', turnId: 'run' } }),
    request('done', { pending: null, identity: { threadId: 't', turnId: 'done' }, output: { results: [] }, settled: true }),
    request('unknown', { pending: { phase: 'dispatching', threadId: 'u', turnId: null } }),
    request('failed', { pending: null, identity: { threadId: 't', turnId: 'failed' }, failure: { code: 'BAD' }, settled: true }),
    request('other', { identity: { threadId: 'foreign', turnId: 'foreign' } }, { ...fence, runId: 'not-this-run' }),
    { path: 'cache.json', value: { runFence: fence, cached: true, taskId: 'cached-result' } }
  ];
  const report = buildAnalysisReport({ documents, runFence: fence });
  for (const state of ['prepared', 'dispatched', 'completed', 'unknown', 'failure']) assert.equal(report.requestStates[state], 1);
  assert.equal(report.invocations.some(item => item.threadId === 'foreign'), false);
  assert.equal(report.physicalStates.completed, 1);
  assert.equal(report.physicalStates.failure, 1);
  assert.equal(report.cacheObservations.count, 1);
  assert.equal(collectAnalysisOwnership(documents).invocations.length, 0, 'unselected project documents cannot imply run ownership');
});

test('eight authored difficulty fixtures preserve exact source spans, distractors, expected boundaries and necessary retrieval opportunities', () => {
  const cases = createScreenplayRecallAcceptanceCases();
  assert.equal(cases.length, 8);
  for (const item of cases) {
    assert.equal(item.provenance, 'assistant_authored_fiction_with_explicit_expected_checks');
    const candidates = item.episodeCandidateResults.flatMap(result => result.candidates);
    assert.ok(candidates.length >= 2);
    for (const candidate of candidates) for (const quote of candidate.occurrenceFacts) {
      assert.equal(Buffer.from(item.document.normalizedText).subarray(quote.sourceSpan.startByte, quote.sourceSpan.endByte).toString('utf8'), quote.text);
    }
    const index = buildAssociationDirectory(candidates, {}, [], {}, item.snapshot);
    coveragePages(index);
    for (const [left, right] of item.expected.necessaryComparisons ?? []) {
      const queryHits = Object.values(index.retrievalLedger).filter(query => query.focusId === left)
        .flatMap(query => query.inspected.map(hit => hit.candidateId));
      assert.ok(queryHits.includes(right), `${item.caseId}: ${left} should receive opportunity to compare ${right}`);
    }
  }
  assert.ok(cases.find(item => item.caseId === 'candidate_misbinding').expected.requiresCandidateRepair.length);
  assert.ok(cases.find(item => item.caseId === 'historical_reuse').expected.defaultAmbiguity.length);
});

test('native child usage excludes only the explicitly marked inherited parent prefix', () => {
  const rows = [
    { type: 'session_meta', ordinal: 0, payload: { id: 'child', forked_from_id: 'parent', parent_thread_id: 'parent',
      subagent_history_start_ordinal: 4, source: { subagent: { thread_spawn: { parent_thread_id: 'parent' } } } } },
    { type: 'event_msg', ordinal: 1, payload: { type: 'task_started', turn_id: 'parent-turn' } },
    { type: 'event_msg', ordinal: 2, payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 99, output_tokens: 11 } } } },
    { type: 'event_msg', ordinal: 3, payload: { type: 'task_complete', turn_id: 'parent-turn' } },
    { type: 'event_msg', ordinal: 4, payload: { type: 'task_started', turn_id: 'child-turn' } },
    { type: 'event_msg', ordinal: 5, payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 20, output_tokens: 3 } } } },
    { type: 'event_msg', ordinal: 6, payload: { type: 'task_complete', turn_id: 'child-turn' } }
  ];
  const report = summarizeOwnedSessions([{ path: 'child.jsonl', rows }], [{ threadId: 'child', turnId: 'child-turn' }]);
  assert.deepEqual(report.usage.values, { input_tokens: 20, output_tokens: 3 });
  assert.equal(report.usage.availability, 'complete');
  assert.deepEqual(report.sessions[0].observedForeignTurns, []);
  delete rows[0].payload.subagent_history_start_ordinal;
  const withoutProof = summarizeOwnedSessions([{ path: 'child.jsonl', rows }], [{ threadId: 'child', turnId: 'child-turn' }]);
  assert.equal(withoutProof.usage.availability, 'unavailable');
});

test('offline comparison measures the same candidate snapshot without claiming byte ratios establish semantic speed', () => {
  const fixture = createScreenplayRecallAcceptanceCases()[0];
  const comparison = compareFrozenCandidateEncoders(fixture.episodeCandidateResults, { label: fixture.caseId });
  assert.equal(comparison.candidateCount, 5);
  assert.ok(comparison.baseline.businessInputBytes > 0);
  assert.ok(comparison.proposed.businessInputBytes > 0);
  assert.equal(comparison.byteDifference, comparison.proposed.businessInputBytes - comparison.baseline.businessInputBytes);
  assert.match(comparison.limitation, /not tokens/);
});

test('model coverage input drops engineering proofs and duplicate channel reasons while preserving all focal, event and two-sided evidence', () => {
  const fixture = createScreenplayRecallAcceptanceCases()[0];
  const candidates = fixture.episodeCandidateResults.flatMap(result => result.candidates);
  const index = buildAssociationDirectory(candidates);
  const raw = coveragePages(index)[0];
  const before = JSON.stringify(raw);
  const wire = compactCoverageInput(raw);
  assert.equal(JSON.stringify(raw), before, 'cache dependency input must remain untouched');
  assert.ok(raw.retrievalQueries.every(query => query.dependencyProof));
  assert.ok(wire.retrievalQueries.every(query => !query.dependencyProof && !query.revisionId && !query.inspectionMeaning && !query.inspected));
  assert.deepEqual(wire.focus, raw.focus);
  assert.deepEqual(wire.events, raw.events);
  assert.deepEqual(wire.clues, raw.clues);
  assert.deepEqual(wire.directory, raw.directory);
  assert.ok(wire.retrievalMatches.some(match => match.sourceClueIds?.length && match.targetClueIds?.length));
  assert.ok(Buffer.byteLength(JSON.stringify(wire)) < Buffer.byteLength(before));
  assert.deepEqual(compactCoverageInput(wire), wire, 'wire projection is idempotent');
});

test('medium and long synthetic frozen candidate snapshots measure strictly lower actual encoded business bytes', () => {
  for (const fixture of createSyntheticEncoderScaleSnapshots([240, 720])) {
    const comparison = compareFrozenCandidateEncoders(fixture.episodeCandidateResults, { label: fixture.caseId, provenance: fixture.provenance });
    assert.ok(comparison.proposed.businessInputBytes < comparison.baseline.businessInputBytes,
      `${fixture.caseId}: ${comparison.proposed.businessInputBytes} must be below ${comparison.baseline.businessInputBytes}`);
    assert.ok(comparison.proposed.directoryEntriesPresented < comparison.baseline.directoryEntriesPresented);
    assert.equal(comparison.provenance, 'synthetic_disjoint_lexical_names_for_encoder_scaling_only');
  }
});

test('CLI exports reviewable fixtures and report outside inputs without invoking models', async () => {
  const root = await mkdtemp(join(tmpdir(), 'screenplay-report-test-'));
  try {
    const output = join(root, 'output');
    const result = await runAnalysisReportCli(['--output', output]);
    assert.equal(result.cases, 8);
    assert.equal(JSON.parse(await readFile(join(output, 'analysis-report.json'), 'utf8')).physicalInvocationCount, 0);
    assert.equal(JSON.parse(await readFile(join(output, 'recall-acceptance-cases.json'), 'utf8')).length, 8);
    await assert.rejects(runAnalysisReportCli(['--project', root, '--run-fence', 'wanted', '--output', output]), /outside the historical project/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
