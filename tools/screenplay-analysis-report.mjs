import { readdir, readFile, mkdir, writeFile } from 'node:fs/promises';
import { basename, join, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildAssociationDirectory, coveragePages, compactCoverageInput } from '../src/server/screenplay-pipeline/resolution-plan.mjs';
import { createScreenplayRecallAcceptanceCases, createSyntheticEncoderScaleSnapshots } from './test-fixtures/screenplay-recall-acceptance.mjs';
import { compactCoverageWireInput } from '../src/server/screenplay-pipeline/matching-input.mjs';

const pairKey = ({ threadId, turnId }) => `${threadId}\0${turnId}`;
const byteSize = value => Buffer.byteLength(JSON.stringify(value));
const sumUsage = values => {
  if (!values.length) return null;
  const result = {};
  for (const value of values) for (const [key, count] of Object.entries(value)) {
    if (Number.isFinite(count)) result[key] = (result[key] ?? 0) + count;
  }
  return Object.keys(result).length ? result : null;
};
const numericUsage = value => value && typeof value === 'object' && Object.values(value).some(Number.isFinite)
  ? Object.fromEntries(Object.entries(value).filter(([, count]) => Number.isFinite(count) && count >= 0)) : null;
const difference = (after, before) => {
  if (!after || !before) return null;
  const result = {};
  for (const [key, value] of Object.entries(after)) {
    if (!Number.isFinite(before[key]) || value < before[key]) return null;
    result[key] = value - before[key];
  }
  return result;
};
const matchesFence = (actual, selected) => !selected ? false : typeof selected === 'string'
  ? actual?.runId === selected : actual && Object.entries(selected).every(([key, value]) => actual[key] === value);
const classify = object => object.cached === true || (object.status ?? object.state) === 'cached' ? 'cached'
  : object.failure || ['failed', 'failed_confirmed', 'interrupted', 'cancelled', 'failure'].includes(object.turnStatus ?? object.status ?? object.state) ? 'failure'
  : object.output || ['completed', 'succeeded', 'terminal_reconciled'].includes(object.status ?? object.state) ? 'completed'
  : object.outcomeUnknown || ['outcome_unknown', 'unknown'].includes(object.status ?? object.state) || object.pending?.phase === 'dispatching' ? 'unknown'
  : object.turnId || object.identity?.turnId || object.pending?.turnId ? 'dispatched' : 'prepared';

export function collectAnalysisOwnership(documents, { runFence = null } = {}) {
  const invocations = new Map(), requests = [], cachedObservations = [];
  const add = (object, context, path) => {
    if (typeof object.threadId !== 'string' || typeof object.turnId !== 'string') return;
    const key = pairKey(object), old = invocations.get(key);
    const state = object.status || object.state || object.outcomeUnknown || object.failure ? classify(object) : context.state ?? classify(object);
    const rank = { prepared: 0, dispatched: 1, unknown: 2, completed: 3, failure: 3, cached: 3 };
    invocations.set(key, { ...old, threadId: object.threadId, turnId: object.turnId,
      phase: old?.phase ?? object.phase ?? context.phase, role: old?.role ?? object.role ?? context.role,
      state: old && rank[old.state] > rank[state] ? old.state : state,
      ownership: 'exact_thread_and_turn', sources: [...new Set([...(old?.sources ?? []), path])] });
  };
  for (const document of documents) {
    const walk = (value, inherited, location) => {
      if (!value || typeof value !== 'object') return;
      if (Array.isArray(value)) { value.forEach((item, index) => walk(item, inherited, `${location}[${index}]`)); return; }
      const fence = value.binding?.runFence ?? value.runFence ?? inherited.fence;
      const selected = document.explicit === true ? !runFence || !fence || matchesFence(fence, runFence) : matchesFence(fence, runFence);
      const context = { fence, phase: value.phase ?? value.stage ?? inherited.phase,
        state: value.status || value.state || value.output || value.failure || value.pending ? classify(value) : inherited.state,
        role: location.includes('children') ? 'child' : location.includes('session.turns') ? 'parent' : value.role ?? inherited.role };
      if (selected) {
        add(value, context, `${document.path}:${location}`);
        if (Array.isArray(value.tasks) && Object.hasOwn(value, 'settled') && (Object.hasOwn(value, 'pending') || value.identity)) {
          const identity = value.identity ?? value.pending;
          requests.push({ source: `${document.path}:${location}`, requestKey: basename(document.path, '.json'),
            phase: context.phase, state: classify(value), identity: identity?.threadId ? {
              threadId: identity.threadId, turnId: identity.turnId ?? null } : null,
            taskCount: value.tasks.length, inputBytes: Number.isFinite(value.inputBytes) ? value.inputBytes : null,
            settled: value.settled === true });
        }
        if (value.cached === true || value.status === 'cached') cachedObservations.push({ source: `${document.path}:${location}` });
      }
      for (const [key, child] of Object.entries(value)) walk(child, context, `${location}.${key}`);
    };
    walk(document.value, { fence: null, phase: document.path.includes('narrative') ? 'importance'
      : document.path.includes('episode') ? 'extraction' : 'unclassified', role: 'physical_request' }, '$');
  }
  const uniqueRequests = new Map();
  const stateRank = { prepared: 0, dispatched: 1, unknown: 2, completed: 3, failure: 3, cached: 3 };
  for (const request of requests) {
    const key = request.identity?.turnId ? `turn:${pairKey(request.identity)}` : `request:${request.requestKey}`;
    const previous = uniqueRequests.get(key);
    if (!previous || stateRank[request.state] >= stateRank[previous.state]) uniqueRequests.set(key, request);
  }
  return { invocations: [...invocations.values()], requests: [...uniqueRequests.values()], cachedObservations };
}

export function summarizeOwnedSessions(sessionFiles, invocations) {
  const owned = new Map();
  for (const invocation of invocations) {
    if (!owned.has(invocation.threadId)) owned.set(invocation.threadId, new Set());
    owned.get(invocation.threadId).add(invocation.turnId);
  }
  const byThread = new Map();
  for (const file of sessionFiles) {
    const meta = file.rows.find(row => row.type === 'session_meta');
    const threadId = meta?.payload?.id;
    if (!owned.has(threadId)) continue;
    const entry = byThread.get(threadId) ?? { threadId, files: [], rows: new Map(), malformedLines: 0, inheritedHistoryBoundaries: [] };
    entry.files.push(file.path); entry.malformedLines += file.malformedLines ?? 0;
    const nativeParent = meta.payload.source?.subagent?.thread_spawn?.parent_thread_id;
    const historyStart = meta.payload.subagent_history_start_ordinal;
    const hasNativeBoundary = typeof nativeParent === 'string' && nativeParent === meta.payload.parent_thread_id
      && nativeParent === meta.payload.forked_from_id && Number.isSafeInteger(historyStart) && historyStart > 0
      && file.rows.every(row => Number.isSafeInteger(row.ordinal));
    // Native subagents persist a copied parent prefix in their own rollout. Its
    // explicit ordinal boundary distinguishes inherited context from child use;
    // a copied parent task_started is not a physical turn of the child thread.
    if (hasNativeBoundary) entry.inheritedHistoryBoundaries.push({ path: file.path, parentThreadId: nativeParent, firstOwnOrdinal: historyStart });
    for (const row of file.rows) {
      if (hasNativeBoundary && row.ordinal < historyStart) continue;
      entry.rows.set(JSON.stringify(row), row);
    }
    byThread.set(threadId, entry);
  }
  const sessions = [], observedTurns = new Map();
  for (const [threadId, ownedTurns] of owned) {
    const source = byThread.get(threadId);
    if (!source) {
      sessions.push({ threadId, files: [], availability: 'unavailable', usage: null,
        reason: 'No session log found for this explicitly owned thread.', turns: [...ownedTurns].map(turnId => ({ turnId, availability: 'unavailable', usage: null })) });
      continue;
    }
    const rows = [...source.rows.values()].sort((a, b) => String(a.timestamp ?? '').localeCompare(String(b.timestamp ?? '')));
    const turns = new Map(); let activeTurn = null, total = null, unassignedUsage = false;
    for (const row of rows) {
      const payload = row.payload;
      if (row.type === 'event_msg' && payload?.type === 'task_started') {
        activeTurn = payload.turn_id ?? payload.turnId;
        if (!activeTurn) continue;
        if (!turns.has(activeTurn)) turns.set(activeTurn, { turnId: activeTurn, startedAt: row.timestamp,
          before: total ? structuredClone(total) : turns.size === 0 && !unassignedUsage ? 'zero' : null,
          after: null, state: 'dispatched' });
      }
      if (row.type === 'turn_context' && payload?.turn_id && !activeTurn) activeTurn = payload.turn_id;
      if (row.type === 'event_msg' && payload?.type === 'token_count') {
        const next = numericUsage(payload.info?.total_token_usage);
        if (!next) continue;
        total = next;
        const turn = turns.get(payload.turn_id ?? activeTurn);
        if (turn) turn.after = structuredClone(total); else unassignedUsage = true;
      }
      if (row.type === 'event_msg' && ['task_complete', 'turn_aborted', 'task_failed'].includes(payload?.type)) {
        const turnId = payload.turn_id ?? payload.turnId ?? activeTurn;
        const turn = turns.get(turnId);
        if (turn) { turn.state = payload.type === 'task_complete' ? 'completed' : 'failure'; turn.completedAt = row.timestamp; }
        if (turnId) observedTurns.set(pairKey({ threadId, turnId }), payload.type === 'task_complete' ? 'completed' : 'failure');
      }
    }
    const exclusivelyOwned = turns.size > 0 && !unassignedUsage && [...turns.keys()].every(turnId => ownedTurns.has(turnId))
      && [...ownedTurns].every(turnId => turns.has(turnId));
    const selected = [...ownedTurns].map(turnId => {
      const turn = turns.get(turnId);
      const before = turn?.before === 'zero' && turn.after ? Object.fromEntries(Object.keys(turn.after).map(key => [key, 0])) : turn?.before;
      const usage = difference(turn?.after, before);
      return { turnId, state: turn?.state ?? 'unknown', startedAt: turn?.startedAt ?? null,
        completedAt: turn?.completedAt ?? null, availability: usage ? 'available' : 'unavailable', usage };
    });
    const usage = exclusivelyOwned ? total : sumUsage(selected.map(turn => turn.usage).filter(Boolean));
    const complete = selected.every(turn => turn.availability === 'available') && source.malformedLines === 0;
    sessions.push({ threadId, files: source.files, availability: !usage ? 'unavailable' : complete ? 'complete' : 'partial', usage,
      inheritedHistoryBoundaries: source.inheritedHistoryBoundaries,
      method: exclusivelyOwned ? 'one_final_cumulative_total_for_exclusively_owned_thread' : 'differences_of_cumulative_totals_for_exact_owned_turns',
      provisional: selected.some(turn => !['completed', 'failure'].includes(turn.state)),
      malformedLines: source.malformedLines, observedForeignTurns: [...turns.keys()].filter(turnId => !ownedTurns.has(turnId)), turns: selected });
  }
  const available = sessions.filter(session => session.usage);
  return { sessions, observedTurns,
    usage: { availability: !available.length ? 'unavailable' : sessions.every(session => session.availability === 'complete') ? 'complete' : 'partial',
      values: sumUsage(available.map(session => session.usage)),
      missingOrPartialThreads: sessions.filter(session => session.availability !== 'complete').map(session => session.threadId),
      note: 'Cached input is a subset of input. No usage event means unavailable, not zero. Final cumulative totals are counted once only when every observed turn belongs to this run; shared threads use per-owned-turn differences.' } };
}

// Offline encoder only. This old material layout is never imported by runtime.
export function legacyFullDirectoryCoveragePages(index, targetBytes = 48_000) {
  const directory = index.directory.map(({ clueIds, ...entry }) => entry);
  const pages = [];
  for (const entry of index.directory.filter(entry => entry.kind !== 'historical')) {
    const add = page => {
      const focus = [...page.focus, { candidateId: entry.candidateId, clueIds: entry.clueIds }];
      const ids = new Set(focus.flatMap(item => item.clueIds));
      return { directory, focus, events: [], clues: index.clues.filter(clue => ids.has(clue.clueId)) };
    };
    const next = add(pages.at(-1) ?? { focus: [] });
    if (pages.length && byteSize(next) <= targetBytes) pages[pages.length - 1] = next; else pages.push(add({ focus: [] }));
  }
  for (const event of index.events) {
    const add = page => {
      const ids = new Set([...page.clues.map(clue => clue.clueId), ...event.clueIds]);
      return { ...page, events: [...page.events, event], clues: index.clues.filter(clue => ids.has(clue.clueId)) };
    };
    const empty = { directory, focus: [], events: [], clues: [] }, next = add(pages.at(-1) ?? empty);
    if (pages.length && byteSize(next) <= targetBytes) pages[pages.length - 1] = next; else pages.push(add(empty));
  }
  return pages;
}

export function compareFrozenCandidateEncoders(candidateResults, { snapshot = null, targetBytes = 48_000, label = 'frozen_candidates', provenance = 'provided_frozen_candidates' } = {}) {
  const candidates = candidateResults.flatMap(result => result.candidates ?? []);
  const events = candidateResults.flatMap(result => (result.checkpoints ?? []).flatMap(checkpoint => checkpoint.narrativeEvents ?? []));
  const index = buildAssociationDirectory(candidates, {}, events, {}, snapshot);
  const old = legacyFullDirectoryCoveragePages(index, targetBytes), current = coveragePages(index, undefined, targetBytes)
    .map(page => compactCoverageWireInput(compactCoverageInput(page)));
  const measure = pages => ({ preparedPages: pages.length, businessInputBytes: pages.reduce((sum, page) => sum + byteSize(page), 0),
    maximumPageBytes: Math.max(0, ...pages.map(byteSize)), directoryEntriesPresented: pages.reduce((sum, page) => sum + page.directory.length, 0) });
  const baseline = measure(old), proposed = measure(current);
  return { label, provenance, candidateCount: candidates.length, eventCount: events.length, indexRevision: index.retrievalIndex.revisionId,
    targetBytes, proposedWireEncoding: 'coverage_request_local_tables_v1', baseline, proposed, byteDifference: proposed.businessInputBytes - baseline.businessInputBytes,
    inputByteReductionRatio: baseline.businessInputBytes ? 1 - proposed.businessInputBytes / baseline.businessInputBytes : null,
    queryCount: Object.keys(index.retrievalLedger).length,
    limitation: 'Same frozen candidates and available evidence, old full-directory encoder versus new local-retrieval encoder. Counts are UTF-8 business payload bytes, not tokens, physical calls, quality, wall-clock speed, or old-engine model replay. Small fixtures can cost more because query provenance is explicit.' };
}

export function buildAnalysisReport({ documents = [], sessionFiles = [], runFence = null, encoderComparisons = [] } = {}) {
  const ownership = collectAnalysisOwnership(documents, { runFence });
  const usage = summarizeOwnedSessions(sessionFiles, ownership.invocations);
  const invocations = ownership.invocations.map(invocation => ({ ...invocation,
    state: usage.observedTurns.get(pairKey(invocation)) ?? invocation.state }));
  const counts = rows => Object.fromEntries(['prepared', 'dispatched', 'completed', 'unknown', 'cached', 'failure']
    .map(state => [state, rows.filter(row => row.state === state).length]));
  return { version: 1, observedAt: new Date().toISOString(), runFence,
    attribution: 'Explicit manifest identities or exact run-fence-bound threadId + turnId; never a timestamp window.',
    physicalInvocationUnit: 'One exact Codex threadId + turnId. A native parent turn may contain multiple provider model requests; this report does not infer their count from cumulative token updates.',
    invocations, physicalInvocationCount: invocations.length, physicalStates: counts(invocations),
    requests: ownership.requests, requestStates: counts(ownership.requests),
    cacheObservations: ownership.cachedObservations.length ? { availability: 'observed', count: ownership.cachedObservations.length }
      : { availability: 'unavailable', count: null },
    sessions: usage.sessions, usage: usage.usage, encoderComparisons,
    limitations: ['Prepared request counts do not establish dispatched model calls.',
      'Raw logs without an exact owned turn are excluded even if timestamps fall inside a run.',
      'Replay and synthetic fixtures establish engineering behavior only; semantic quality and extraction recall require the separately recorded live acceptance run.'] };
}

async function walkFiles(root, extension) {
  const result = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) result.push(...await walkFiles(path, extension));
    else if (entry.isFile() && path.endsWith(extension)) result.push(path);
  }
  return result;
}
const within = (root, path) => { const rel = relative(root, path); return rel === '' || !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`); };
const markdown = report => `# 剧本分析采证报告\n\n${report.attribution}\n\n已归属物理调用：${report.physicalInvocationCount}；usage：${report.usage.availability}。缓存命中观测：${report.cacheObservations.availability}。\n\n| 输入 | 候选 | 旧目录字节 | 新检索字节 | 差值 |\n| --- | ---: | ---: | ---: | ---: |\n${report.encoderComparisons.map(item => `| ${item.label} | ${item.candidateCount} | ${item.baseline.businessInputBytes} | ${item.proposed.businessInputBytes} | ${item.byteDifference} |`).join('\n')}\n\n字节仅包含实际编码的业务资料；不是 token、调用费用、模型质量或实测提速。小样例查询来源账可能增加输入。详细逐线程归属、累计用量差分、缺失数据及请求状态见 analysis-report.json。\n\n${report.limitations.map(line => `- ${line}`).join('\n')}\n`;

export async function runAnalysisReportCli(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 2) {
    if (!['--project', '--run-fence', '--manifest', '--sessions', '--output', '--candidate-file'].includes(argv[index]) || !argv[index + 1]) {
      throw new Error('Usage: node tools/screenplay-analysis-report.mjs --output <new-directory> [--project <project> --run-fence <runId|JSON>] [--manifest <JSON>] [--sessions <isolated-sessions>] [--candidate-file <frozen-results.json>]');
    }
    options[argv[index].slice(2)] = argv[index + 1];
  }
  if (!options.output) throw new Error('--output is required');
  if (options.project && !options['run-fence'] && !options.manifest) throw new Error('Project observation requires --run-fence or an explicit --manifest; timestamp-only attribution is forbidden.');
  const output = resolve(options.output);
  for (const input of [options.project, options.sessions].filter(Boolean)) if (within(resolve(input), output)) throw new Error('Output must be outside the historical project and session directories.');
  const runFence = options['run-fence']?.startsWith('{') ? JSON.parse(options['run-fence']) : options['run-fence'] ?? null;
  const documents = [], sessionFiles = [];
  if (options.manifest) documents.push({ path: resolve(options.manifest), value: JSON.parse(await readFile(options.manifest, 'utf8')), explicit: true });
  if (options.project) for (const path of await walkFiles(join(resolve(options.project), 'cache', 'screenplay'), '.json')) {
    documents.push({ path, value: JSON.parse(await readFile(path, 'utf8')) });
  }
  if (options.sessions) for (const path of await walkFiles(resolve(options.sessions), '.jsonl')) {
    const rows = []; let malformedLines = 0;
    for (const line of (await readFile(path, 'utf8')).split('\n').filter(line => line.trim())) {
      try { rows.push(JSON.parse(line)); } catch { malformedLines += 1; }
    }
    sessionFiles.push({ path, rows, malformedLines });
  }
  const cases = createScreenplayRecallAcceptanceCases();
  const scaleSnapshots = createSyntheticEncoderScaleSnapshots();
  const encoderComparisons = [...cases, ...scaleSnapshots].map(item => compareFrozenCandidateEncoders(item.episodeCandidateResults,
    { snapshot: item.snapshot, label: item.caseId, provenance: item.provenance }));
  if (options['candidate-file']) {
    const source = JSON.parse(await readFile(options['candidate-file'], 'utf8'));
    const results = Array.isArray(source) ? source : source.episodeCandidateResults ?? (source.candidates ? [source] : null);
    if (!results) throw new Error('candidate-file must contain one result, result array, or episodeCandidateResults');
    encoderComparisons.push(compareFrozenCandidateEncoders(results, { snapshot: source.snapshot ?? null, label: basename(options['candidate-file']) }));
  }
  const report = buildAnalysisReport({ documents, sessionFiles, runFence, encoderComparisons });
  await mkdir(output, { recursive: true });
  await writeFile(join(output, 'analysis-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(join(output, 'analysis-report.md'), markdown(report));
  await writeFile(join(output, 'recall-acceptance-cases.json'), `${JSON.stringify(cases, null, 2)}\n`);
  return { output, cases: cases.length, physicalInvocations: report.physicalInvocationCount, usage: report.usage.availability };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runAnalysisReportCli(process.argv.slice(2)).then(result => process.stdout.write(`${JSON.stringify(result)}\n`))
    .catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
