import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, readFile, appendFile, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import { prepareScreenplaySource } from '../src/server/screenplay-pipeline/source-document.mjs';
import { screenplayPipelinePaths } from '../src/server/screenplay-pipeline/contracts.mjs';
import { extractEpisodeCandidates } from '../src/server/screenplay-pipeline/episode-candidate-extraction.mjs';
import { canonicalCandidates } from '../src/server/screenplay-pipeline/episode-category-turn.mjs';
import { readEpisodeCandidateResult, validateEpisodeCandidateResult } from '../src/server/screenplay-pipeline/episode-candidate-store.mjs';
import { episodeCandidateOutputSchema, CURRENT_EPISODE_SCHEMA_VERSION, jsonSha256 } from '../src/server/screenplay-pipeline/episode-candidate-schema.mjs';
import { requestEpisodeCandidateRepair, runEpisodeCandidateRepair, grantPendingEpisodeCandidateRepairRetries, grantEpisodeCandidateRepairRetries, revalidateEpisodeCandidateRepairReceipt } from '../src/server/screenplay-pipeline/episode-candidate-repair.mjs';
import { readEpisodeCandidateRevision } from '../src/server/screenplay-pipeline/episode-candidate-revisions.mjs';
import { readEpisodeExtractionState, writeEpisodeExtractionState, validateEpisodeExtractionState } from '../src/server/screenplay-pipeline/episode-extraction-state.mjs';
import { readScreenplayAgentPrompt } from '../src/server/screenplay-pipeline/agent-prompt-resource.mjs';
import { nativeSessionFixture } from './fixtures/screenplay-native-session.mjs';
import { installScreenplayAgentPromptFixtures } from './fixtures/screenplay-agent-prompts.mjs';
import { buildEpisodeRepairSourceBindings, validateEpisodeRepairSourceDispositions } from '../src/server/screenplay-pipeline/episode-repair-sources.mjs';
import { ensureMergeBlocks } from '../src/server/screenplay-pipeline/first-merge-block-state.mjs';
import { createMergeBlockRunner } from '../src/server/screenplay-pipeline/merge-block-runner.mjs';
import { readMergeExecutionSnapshot, resumeReconciledMatching } from '../src/server/screenplay-pipeline/merge-execution-state.mjs';
import { MergePartitionStore } from '../src/server/screenplay-pipeline/first-merge-partition-store.mjs';
import { createSoftwareWorkspace } from '../src/server/software-workspace.mjs';
import { createScreenplayPipelineSupervisor } from '../src/server/screenplay-pipeline-supervisor.mjs';
import { coverageAnswerFixture, resolutionAnswerFixture } from './fixtures/screenplay-resolution.mjs';
import { SeriesAssetLibrary } from '../src/server/series-assets.mjs';
import { createHistoricalContextReader } from '../src/server/screenplay-pipeline/historical-retrieval.mjs';
import { createScreenplayCodexTurnPorts } from '../src/server/screenplay-codex-turn-ports.mjs';
import { episodeEvidenceTransport } from '../src/server/screenplay-pipeline/episode-evidence-transport.mjs';
import { candidateRevisionEpisodeRoot, readCandidateRevisionJson, writeCandidateRevisionJson } from '../src/server/screenplay-pipeline/episode-candidate-revisions.mjs';

const station = { sceneIndex: 1, text: '老张拿着车票。' };
const hospital = { sceneIndex: 2, text: '老张坐在病床旁。' };
const person = (name, facts) => ({ name, category: 'characters', subjectKind: 'individual', aliases: [], evidence: [],
  identityFacts: [], relationships: [], retrievalHints: [], visualForms: [{ proposedName: name, scriptSetting: '',
    visualDescription: '', scriptSettingEvidence: [], evidence: [], occurrenceFacts: facts }] });
const outputFor = split => (task, input) => {
  const result = task.category === 'narrative' ? { narrativeEvents: [] }
  : task.category === 'people' ? { entities: split ? [person('站台老张', [station]), person('医院老张', [hospital])]
    : [person('老张', [station, hospital])] }
  : task.category === 'scene_props' ? { entities: [{ name: '车票', category: 'props', aliases: [], evidence: [], retrievalHints: [],
    visualForms: [{ proposedName: '车票', scriptSetting: '', visualDescription: '', scriptSettingEvidence: [],
      evidence: [], occurrenceFacts: [station] }] }] } : { entities: [] };
  if (input.candidateRepair) result.sourceDispositions = input.candidateRepair.bindingsByCategory[task.category].map(binding => {
    const targetIndex = result.entities.findIndex(entity => entity.visualForms.some(visual => visual.occurrenceFacts
      .some(quote => quote.text === binding.quote.text && quote.sceneIndex === binding.quote.sceneIndex))) + 1;
    assert.ok(targetIndex > 0);
    return { sourceRef: binding.sourceRef, disposition: 'assigned', reason: '原出场映射到经核实的本集对象',
      assignments: [{ targetIndex, visualIndex: 1, purpose: 'occurrence', quote: {
        sceneIndex: binding.quote.sceneIndex, text: binding.quote.text } }] };
  });
  return result;
};
const hash = text => createHash('sha256').update(text).digest('hex');
const withRules = (sharedAssetsRoot, run) => async input => {
  const prompt = await readScreenplayAgentPrompt({ sharedAssetsRoot, task: 'episode_parent' });
  const tasks = await Promise.all(input.tasks.map(async task => ({ ...task,
    prompt: await readScreenplayAgentPrompt({ sharedAssetsRoot, task: 'candidate', category: task.category }) })));
  return run({ ...input, prompt, tasks, recordSession: session => input.recordSession({ ...session,
    answerTransportVersion: 3, ruleFingerprints: { parent: hash(prompt),
      tasks: Object.fromEntries(tasks.map(task => [task.category, hash(task.prompt)])) } }) });
};
async function fixture(t) {
  const projectRoot = await mkdtemp(join(tmpdir(), 'ka-candidate-repair-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const engineRoot = join(projectRoot, 'engine');
  await installScreenplayAgentPromptFixtures(engineRoot);
  const sharedAssetsRoot = join(engineRoot, 'assets');
  const prepared = await prepareScreenplaySource({ projectId: 'repair', filename: 'source.txt',
    buffer: Buffer.from('第一集\n第1场 站台\n老张拿着车票。\n第2场 医院\n老张坐在病床旁。\n第二集\n第1场 会议室\n站台的老张与医院的老张不是同一个人。'),
    createdAt: '2026-09-10T00:00:00.000Z', extractDocxText: async () => '' });
  const document = { ...prepared.document, phase: 'frozen' };
  const original = await extractEpisodeCandidates({ projectRoot, document, episodeIndex: 1, operationId: 'initial',
    runEpisodeSession: withRules(sharedAssetsRoot, nativeSessionFixture(outputFor(false))) });
  assert.equal(original.status, 'succeeded');
  return { projectRoot, document, sharedAssetsRoot, original };
}

test('exact native receipt revalidation preserves the failed charge and survives a crash before snapshot publication without redispatch', async t => {
  const f = await fixture(t), originalState = await readEpisodeExtractionState(f.projectRoot, 1, f.document);
  const request = await requestEpisodeCandidateRepair({ ...f, episodeIndex: 1, operationId: 'parser-recovery', categories: ['people'], reason: '拆开老张' });
  let captured, nativeInput;
  await assert.rejects(runEpisodeCandidateRepair({ ...f, request, runEpisodeSession: async input => {
    nativeInput = input;
    const execute = nativeSessionFixture(outputFor(true));
    const round = await execute({ ...input, onChildResult: async response => {
      captured = response;
      await input.onChildResult({ category: response.category, threadId: response.threadId, turnId: response.turnId,
        error: { code: 'EPISODE_AGENT_OUTPUT_INVALID', message: '子答卷引用了未知原文证据' } });
    } });
    round.session.children = originalState.categories.map(entry => {
      const old = entry.response, turns = [{ threadId: old.threadId, turnId: old.turnId, status: 'completed' }];
      if (entry.category === 'people') turns.push({ threadId: captured.threadId, turnId: captured.turnId, status: 'completed' });
      return { threadId: old.threadId, parentThreadId: round.session.parentThreadId, agentPath: `/root/${entry.category}`, turns };
    });
    await input.recordSession(round.session);
    throw Object.assign(new Error('one real turn budget'), { code: 'SCREENPLAY_RUN_PAUSED' });
  } }), { code: 'SCREENPLAY_RUN_PAUSED' });
  const path = join(candidateRevisionEpisodeRoot(f.projectRoot, 1), 'pending', `${request.repairId}.json`);
  const before = await readCandidateRevisionJson(f.projectRoot, path), failed = before.state.categories[0].attempts.at(-1);
  assert.equal(before.state.categories[0].executionFailures, 1);
  const changedBindings = structuredClone(before);
  changedBindings.bindingsByCategory.people.pop();
  await writeCandidateRevisionJson(f.projectRoot, path, changedBindings);
  await assert.rejects(revalidateEpisodeCandidateRepairReceipt({ ...f, request,
    runEpisodeSession: async () => assert.fail('changed frozen source bindings must fail before receipt reads') }),
  { code: 'EPISODE_CANDIDATE_REVISION_INVALID' });
  await writeCandidateRevisionJson(f.projectRoot, path, before);
  const transport = episodeEvidenceTransport(nativeInput.tasks[0].outputSchema), raw = transport.project(captured.output);
  for (const disposition of raw.sourceDispositions) for (const assignment of disposition.assignments) {
    assignment.quote = raw.quoteTable.find(quote => quote.id === assignment.quote).text;
  }
  const message = output => [{ type: 'agentMessage', text: JSON.stringify(output) }];
  const threads = new Map();
  threads.set(before.state.session.parentThreadId, { id: before.state.session.parentThreadId,
    turns: before.state.session.turns.map(turn => ({ id: turn.turnId, status: turn.status,
      items: message({ accepted: before.state.categories.map(entry => entry.category), rework: [] }) })) });
  for (const child of before.state.session.children) threads.set(child.threadId, { id: child.threadId, parentThreadId: child.parentThreadId,
    source: { subAgent: { thread_spawn: { agent_path: child.agentPath, depth: 1 } } },
    turns: child.turns.map(turn => ({ id: turn.turnId, status: turn.status,
      items: message(child.agentPath === '/root/people' ? raw : { quoteTable: [] }) })) });
  let dispatches = 0, reads = 0;
  const forbid = async () => { dispatches++; assert.fail('read-only recovery cannot dispatch or interrupt'); };
  const client = { startThread: forbid, startTurn: forbid, resumeThread: forbid, interruptTurn: forbid,
    readThread: async id => { reads++; return { thread: structuredClone(threads.get(id)) }; },
    listThreads: async () => ({ data: before.state.session.children.map(child => ({ id: child.threadId })), nextCursor: null }),
    subscribeNotifications: () => () => {} };
  const ports = createScreenplayCodexTurnPorts({ workingDirectory: f.projectRoot, withAppServerClient: op => op(client) });
  const parentThread = threads.get(before.state.session.parentThreadId), parentTurn = parentThread.turns.at(-1);
  parentThread.turns.push({ ...parentTurn, id: 'unauthorized-later-turn' });
  await assert.rejects(revalidateEpisodeCandidateRepairReceipt({ ...f, request, runEpisodeSession: ports.runEpisodeSession }),
    { code: 'EPISODE_RECEIPT_REVALIDATION_INVALID' });
  assert.deepEqual(await readCandidateRevisionJson(f.projectRoot, path), before);
  parentThread.turns.pop();
  let commits = 0;
  await assert.rejects(revalidateEpisodeCandidateRepairReceipt({ ...f, request, runEpisodeSession: ports.runEpisodeSession,
    control: { commit: async operation => { if (++commits === 2) throw new Error('crash-before-publish'); return operation(); } } }), /crash-before-publish/);
  assert.deepEqual(await readEpisodeCandidateResult(f.projectRoot, 1, f.document), f.original);
  const persisted = await readCandidateRevisionJson(f.projectRoot, path);
  assert.equal(persisted.receiptRevalidation.modelCalls, 0);
  assert.deepEqual(persisted.state.categories[0].attempts.at(-1), failed);
  assert.equal(persisted.state.categories[0].executionFailures, 1);
  assert.equal(persisted.state.semanticReworkRounds, before.state.semanticReworkRounds);
  const changedProof = structuredClone(persisted);
  changedProof.state.categories[0].receiptRevalidation.rawOutputSha256 = 'f'.repeat(64);
  await writeCandidateRevisionJson(f.projectRoot, path, changedProof);
  await assert.rejects(revalidateEpisodeCandidateRepairReceipt({ ...f, request,
    runEpisodeSession: async () => assert.fail('changed persisted receipt proof must fail before reads') }),
  { code: 'EPISODE_EXTRACTION_STATE_INVALID' });
  await writeCandidateRevisionJson(f.projectRoot, path, persisted);
  const count = reads;
  const result = await revalidateEpisodeCandidateRepairReceipt({ ...f, request, runEpisodeSession: async () => assert.fail('persisted receipt must resume without reads or dispatch') });
  assert.equal(result.status, 'succeeded');
  assert.equal(reads, count); assert.equal(dispatches, 0);
  const revision = await readEpisodeCandidateRevision(f.projectRoot, 1, f.document);
  assert.equal(revision.receiptRevalidation.parent.turnId, parentTurn.id);
  assert.equal(revision.state.categories[0].receiptRevalidation.turnId, captured.turnId);
  assert.equal(revision.state.categories[0].executionFailures, 1);
  for (const entry of revision.state.categories.slice(1)) assert.deepEqual(entry.response, originalState.categories.find(old => old.category === entry.category).response);
  await revalidateEpisodeCandidateRepairReceipt({ ...f, request, runEpisodeSession: async () => assert.fail('published replay cannot dispatch') });
  const next = await requestEpisodeCandidateRepair({ ...f, episodeIndex: 1, operationId: 'repair-after-revalidation',
    categories: ['scene_props'], reason: '复核车票，people原重验证回执继续保留' });
  await runEpisodeCandidateRepair({ ...f, request: next, runEpisodeSession: withRules(f.sharedAssetsRoot, nativeSessionFixture(outputFor(true))) });
  const newer = await readEpisodeCandidateRevision(f.projectRoot, 1, f.document);
  assert.equal(newer.state.categories[0].retainedReceipt, true);
  assert.equal(newer.state.categories[0].receiptRevalidation.repairId, request.repairId);
  assert.equal(newer.state.categories[0].executionFailures, 1);
  assert.equal(newer.state.semanticReworkRounds, 2);
});

test('v13 requires retrieval hint arrays for each asset category and retains exact source', async t => {
  const f = await fixture(t), quote = station;
  const entity = person('老张', [quote]);
  entity.retrievalHints = [{ searchPhrases: [' 站台车票 ', '站台车票'], qualification: '不是医院的老张', evidence: [quote] }];
  const output = { entities: [entity] };
  const candidates = canonicalCandidates({ output, category: 'people', episode: f.document.episodes[0], document: f.document });
  assert.deepEqual(candidates[0].entity.retrievalHints[0].searchPhrases, ['站台车票']);
  assert.equal(candidates[0].entity.retrievalHints[0].evidence[0].text, quote.text);
  const offset = candidates[0].entity.retrievalHints[0].evidence[0].sourceSpan;
  assert.equal(Buffer.from(f.document.normalizedText).subarray(offset.startByte, offset.endByte).toString(), quote.text);
  delete entity.retrievalHints;
  assert.throws(() => canonicalCandidates({ output, category: 'people', episode: f.document.episodes[0], document: f.document }),
    { code: 'EPISODE_AGENT_OUTPUT_INVALID' });
  entity.retrievalHints = null;
  assert.throws(() => canonicalCandidates({ output, category: 'people', episode: f.document.episodes[0], document: f.document }),
    { code: 'EPISODE_AGENT_OUTPUT_INVALID' });
  for (const category of ['people', 'scene_props', 'creatures']) {
    const schema = episodeCandidateOutputSchema({ category, episodeIndex: 1, sourceFingerprint: f.document.sourceFingerprint,
      version: CURRENT_EPISODE_SCHEMA_VERSION });
    assert.ok(schema.properties.entities.items.required.includes('retrievalHints'));
    new Ajv2020({ strict: true }).compile(schema);
  }
});

test('current reads, completed extraction replay and repair reject v12 receipts without upgrading or dispatching', async t => {
  const f = await fixture(t), originalState = await readEpisodeExtractionState(f.projectRoot, 1, f.document);
  const baseFile = join(screenplayPipelinePaths(f.projectRoot).coreferenceCandidates, '第0001集.json');
  const originalBytes = await readFile(baseFile), oldState = structuredClone(originalState);
  oldState.schemaVersion = 12;
  for (const entry of oldState.categories) {
    const schema = episodeCandidateOutputSchema({ episodeIndex: 1, category: entry.category,
      sourceFingerprint: f.document.sourceFingerprint, version: 12 });
    entry.checkpoint.schemaId = schema.$id; entry.checkpoint.schemaSha256 = jsonSha256(schema);
    for (const candidate of entry.candidates) delete candidate.entity.retrievalHints;
    for (const entity of entry.response.output.entities ?? []) delete entity.retrievalHints;
  }
  oldState.checkpoints = oldState.categories.map(entry => entry.checkpoint);
  oldState.candidates = oldState.categories.flatMap(entry => entry.candidates);
  const oldResult = { ...structuredClone(f.original), checkpoints: oldState.checkpoints, candidates: oldState.candidates };
  await writeEpisodeExtractionState(f.projectRoot, oldState, f.document);
  await writeFile(baseFile, JSON.stringify(oldResult));
  const failIfDispatched = async () => assert.fail('old protocol cannot execute or consume a repair wave');
  await assert.rejects(readEpisodeCandidateResult(f.projectRoot, 1, f.document), { code: 'EPISODE_EXTRACTION_RESTART_REQUIRED' });
  await assert.rejects(extractEpisodeCandidates({ ...f, episodeIndex: 1, operationId: 'initial', runEpisodeSession: failIfDispatched }),
    { code: 'EPISODE_EXTRACTION_RESTART_REQUIRED' });
  assert.deepEqual(await readEpisodeExtractionState(f.projectRoot, 1, f.document), oldState);
  await writeFile(baseFile, originalBytes);
  await writeEpisodeExtractionState(f.projectRoot, originalState, f.document);
  await assert.rejects(extractEpisodeCandidates({ ...f, episodeIndex: 1, operationId: 'initial', runEpisodeSession: failIfDispatched,
    storage: { readState: async () => originalState, readResult: async () => oldResult } }), { code: 'EPISODE_EXTRACTION_RESTART_REQUIRED' });
  const mixed = structuredClone(f.original); mixed.checkpoints[1] = oldResult.checkpoints[1];
  assert.throws(() => validateEpisodeCandidateResult(mixed, f.document, 1), { code: 'EPISODE_EXTRACTION_RESTART_REQUIRED' });
  const retained = structuredClone(originalState);
  retained.repairId = 'f'.repeat(64); retained.categories[1].checkpoint = oldResult.checkpoints[1];
  retained.categories[1].retainedReceipt = true; retained.checkpoints = retained.categories.map(entry => entry.checkpoint);
  assert.throws(() => validateEpisodeExtractionState(retained, f.document, 1), { code: 'EPISODE_EXTRACTION_STATE_INVALID' });
  const request = await requestEpisodeCandidateRepair({ ...f, episodeIndex: 1, operationId: 'reject-old-repair', categories: ['people'], reason: '当前协议才能修订' });
  await writeEpisodeExtractionState(f.projectRoot, oldState, f.document);
  await assert.rejects(runEpisodeCandidateRepair({ ...f, request, runEpisodeSession: failIfDispatched }), { code: 'EPISODE_EXTRACTION_RESTART_REQUIRED' });
  assert.deepEqual(await readEpisodeExtractionState(f.projectRoot, 1, f.document), oldState);
  assert.deepEqual(await readFile(baseFile), originalBytes);
  assert.equal(await readEpisodeCandidateRevision(f.projectRoot, 1, f.document), null);
});

test('a completed episode repairs only people, retains three receipts, advances an immutable snapshot and replays without work', async t => {
  const f = await fixture(t);
  const baseFile = join(screenplayPipelinePaths(f.projectRoot).coreferenceCandidates, '第0001集.json');
  const originalBytes = await readFile(baseFile);
  const request = await requestEpisodeCandidateRepair({ ...f, episodeIndex: 1, operationId: 'repair-one',
    candidateIds: [f.original.candidates[0].candidateId], reason: '两位老张被错误绑定', sourceContexts: [{ episodeIndex: 2, sceneIndex: 3 }] });
  let calls = 0;
  const runEpisodeSession = withRules(f.sharedAssetsRoot, nativeSessionFixture(outputFor(true), () => calls++));
  const observe = async input => {
    assert.deepEqual(input.tasks.filter(task => task.execute).map(task => task.category), ['people']);
    assert.equal(input.retainedResults.length, 3);
    assert.ok(input.retainedResults.every(item => item.receipt.turnId));
    assert.equal(input.candidateRepair.parentMode, 'resume');
    assert.match(input.tasks[0].instruction, /站台的老张与医院的老张不是同一个人/);
    return runEpisodeSession(input);
  };
  const result = await runEpisodeCandidateRepair({ ...f, request, runEpisodeSession: observe, episodeCandidateResults: [f.original] });
  assert.equal(calls, 1);
  assert.equal(result.episodeCandidateResults[0].candidates.length, 3);
  assert.ok(result.changedCandidateIds.every(id => /^CAND-EP0001-CHAR-[0-9]{4}$/u.test(id)));
  assert.ok(result.episodeCandidateResults[0].candidates.filter(candidate => candidate.category === 'characters')
    .every(candidate => candidate.revisionId === result.revisionId));
  assert.ok(result.changedCandidateIds.every(id => result.lineageByCandidateId[id].includes(f.original.candidates[0].candidateId)));
  const current = await readEpisodeCandidateResult(f.projectRoot, 1, f.document);
  assert.deepEqual(current, result.episodeCandidateResults[0]);
  assert.deepEqual(current.candidates.find(candidate => candidate.category === 'props'), f.original.candidates.find(candidate => candidate.category === 'props'));
  assert.deepEqual(await readFile(baseFile), originalBytes);
  assert.equal((await readEpisodeExtractionState(f.projectRoot, 1, f.document)).semanticReworkRounds, 0);
  assert.equal((await readEpisodeCandidateRevision(f.projectRoot, 1, f.document)).state.semanticReworkRounds, 1);
  await runEpisodeCandidateRepair({ ...f, request, runEpisodeSession: async () => assert.fail('replay cannot dispatch') });
  assert.deepEqual(await requestEpisodeCandidateRepair({ ...f, episodeIndex: 1, operationId: 'repair-one',
    candidateIds: [f.original.candidates[0].candidateId], reason: '两位老张被错误绑定', sourceContexts: [{ episodeIndex: 2, sceneIndex: 3 }] }), request);
});

test('changed rules derive a revision parent and unchanged categories keep their exact original receipt', async t => {
  const f = await fixture(t);
  await appendFile(join(f.sharedAssetsRoot, '剧本资产分析/单集主会话.md'), '\n新的修订规则。');
  const request = await requestEpisodeCandidateRepair({ ...f, episodeIndex: 1, operationId: 'new-rules', categories: ['people'], reason: '拆开老张' });
  let observed;
  const execute = nativeSessionFixture(outputFor(true));
  const result = await runEpisodeCandidateRepair({ ...f, request, runEpisodeSession: async input => {
    observed = input; return execute({ ...input, session: { ...input.session, parentThreadId: 'derived-parent' } });
  } });
  assert.equal(observed.session.parentThreadId, null);
  assert.equal(observed.candidateRepair.parentMode, 'derived');
  assert.equal(observed.retainedResults.length, 3);
  assert.equal(result.changedCandidateIds.length, 2);
});

test('unknown repair preserves the original current snapshot and resumes its exact session', async t => {
  const f = await fixture(t);
  const request = await requestEpisodeCandidateRepair({ ...f, episodeIndex: 1, operationId: 'unknown', categories: ['people'], reason: '拆开老张' });
  let calls = 0;
  const execute = withRules(f.sharedAssetsRoot, nativeSessionFixture(outputFor(true)));
  await assert.rejects(runEpisodeCandidateRepair({ ...f, request, runEpisodeSession: async input => {
    calls++; await execute(input); throw Object.assign(new Error('lost receipt'), { outcomeUnknown: true });
  } }), { outcomeUnknown: true });
  assert.deepEqual(await readEpisodeCandidateResult(f.projectRoot, 1, f.document), f.original);
  const originalPrompt = await readFile(join(f.sharedAssetsRoot, '剧本资产分析/单集主会话.md'), 'utf8');
  await appendFile(join(f.sharedAssetsRoot, '剧本资产分析/单集主会话.md'), '\n后来编辑的规则。');
  const result = await runEpisodeCandidateRepair({ ...f, request, runEpisodeSession: async input => {
    assert.equal(input.reconcile, true);
    assert.ok(input.tasks.every(task => !task.execute));
    assert.equal(input.prompt, originalPrompt, 'unknown receipt recovery must retain its frozen rules');
    return { session: input.session, results: [], review: { accepted: input.tasks.map(task => task.category), rework: [] }, parentError: null };
  } });
  assert.equal(calls, 1);
  assert.equal(result.changedCandidateIds.length, 2);
});

test('failed local repair spends only its original group budget and continue grants exactly one once', async t => {
  const f = await fixture(t);
  const request = await requestEpisodeCandidateRepair({ ...f, episodeIndex: 1, operationId: 'failure', categories: ['people'], reason: '核对老张' });
  let calls = 0;
  const failSession = withRules(f.sharedAssetsRoot, async input => {
    calls++;
    const session = structuredClone(input.session);
    session.turns.push({ threadId: session.parentThreadId, turnId: `failed-parent-${calls}`, status: 'completed' });
    await input.recordSession(session);
    const response = { category: 'people', threadId: 'failed-people', turnId: `failed-${calls}`,
      toolCalls: [], output: {}, error: { code: 'MODEL_UNAVAILABLE', message: 'known failure' } };
    await input.onChildResult(response);
    return { session, results: [response], review: { accepted: input.tasks.map(task => task.category), rework: [] }, parentError: null };
  });
  await assert.rejects(runEpisodeCandidateRepair({ ...f, request, runEpisodeSession: failSession }), { retriesExhausted: true });
  assert.equal(calls, 6);
  assert.deepEqual(await readEpisodeCandidateResult(f.projectRoot, 1, f.document), f.original);
  const bypass = await requestEpisodeCandidateRepair({ ...f, episodeIndex: 1, operationId: 'new-id-same-failure', categories: ['people'], reason: '不能换号清账' });
  await assert.rejects(runEpisodeCandidateRepair({ ...f, request: bypass, runEpisodeSession: async () => assert.fail('cannot bypass original budget') }),
    { code: 'EPISODE_REPAIR_PENDING_CONFLICT' });
  const granted = await grantEpisodeCandidateRepairRetries({ ...f, request, operationId: 'grant-once' });
  assert.equal(granted.categories[0].failureLimit, 7);
  assert.equal(granted.categories[0].executionFailures, 6);
  assert.ok(granted.categories.slice(1).every(category => category.executionFailures === 0 && category.failureLimit === 6));
  assert.deepEqual(await grantEpisodeCandidateRepairRetries({ ...f, request, operationId: 'grant-once' }), granted);
  await runEpisodeCandidateRepair({ ...f, request,
    runEpisodeSession: withRules(f.sharedAssetsRoot, nativeSessionFixture(outputFor(true))) });
  assert.equal((await readEpisodeCandidateRevision(f.projectRoot, 1, f.document)).state.categories[0].executionFailures, 6);
});

test('manual continuation of a semantic repair grants one round to the same pending revision', async t => {
  const f = await fixture(t);
  const request = await requestEpisodeCandidateRepair({ ...f, episodeIndex: 1, operationId: 'semantic-repair',
    categories: ['people'], reason: '核对同名人物的原文归属' });
  let calls = 0;
  const adapter = nativeSessionFixture(outputFor(true));
  const needsReview = withRules(f.sharedAssetsRoot, async input => {
    calls++;
    const result = await adapter(input);
    return { ...result, review: { accepted: ['scene_props', 'creatures', 'narrative'],
      rework: [{ category: 'people', instruction: '重新核对站台与医院的主体归属' }] } };
  });
  await assert.rejects(runEpisodeCandidateRepair({ ...f, request, runEpisodeSession: needsReview }), { retriesExhausted: true });
  const initialCalls = calls;
  await grantPendingEpisodeCandidateRepairRetries({ ...f, operationId: 'manual-semantic-one' });
  const granted = await grantEpisodeCandidateRepairRetries({ ...f, request, operationId: 'manual-semantic-one' });
  assert.equal(granted.manualRetry, true);
  assert.equal(granted.semanticReworkRounds, 3);
  assert.equal(granted.semanticReworkLimit, 3);
  await assert.rejects(runEpisodeCandidateRepair({ ...f, request, runEpisodeSession: needsReview }), { retriesExhausted: true });
  assert.equal(calls, initialCalls + 1);
  await grantPendingEpisodeCandidateRepairRetries({ ...f, operationId: 'manual-semantic-one' });
  await assert.rejects(runEpisodeCandidateRepair({ ...f, request, runEpisodeSession: needsReview }), { retriesExhausted: true });
  assert.equal(calls, initialCalls + 1, 'replaying the authorization cannot dispatch another repair');
  assert.deepEqual(await readEpisodeCandidateResult(f.projectRoot, 1, f.document), f.original);
});

test('source dispositions require every original usage and reject copied wide quotes even when the extra target is undeclared', async t => {
  const f = await fixture(t), bindings = buildEpisodeRepairSourceBindings(f.original).people;
  const output = outputFor(true)({ category: 'people' }, { candidateRepair: { bindingsByCategory: { people: bindings } } });
  const verify = value => validateEpisodeRepairSourceDispositions({ output: value, bindings, document: f.document, episode: f.document.episodes[0] });
  assert.equal(verify(output).length, bindings.length);
  const missing = structuredClone(output); missing.sourceDispositions.pop();
  assert.throws(() => verify(missing), { code: 'EPISODE_REPAIR_SOURCE_DISPOSITION_INVALID' });
  const copied = structuredClone(output); copied.entities[1].visualForms[0].occurrenceFacts.push(station);
  assert.throws(() => verify(copied), { code: 'EPISODE_REPAIR_SOURCE_DISPOSITION_INVALID' });
  const withdrawn = structuredClone(output); withdrawn.sourceDispositions[0] = { sourceRef: bindings[0].sourceRef,
    disposition: 'withdrawn', reason: '旧提取把误读来源当作该人物出场，复核撤销该用途', assignments: [] };
  assert.equal(verify(withdrawn).length, bindings.length);
  const request = await requestEpisodeCandidateRepair({ ...f, episodeIndex: 1, operationId: 'missing-source', categories: ['people'], reason: '来源处置必须完整' });
  await assert.rejects(runEpisodeCandidateRepair({ ...f, request, runEpisodeSession: nativeSessionFixture(() => ({ ...output, sourceDispositions: [] })) }),
    { retriesExhausted: true });
  assert.deepEqual(await readEpisodeCandidateResult(f.projectRoot, 1, f.document), f.original);
});

test('historical repair contexts are verified against the frozen series archive, kept separate and frozen for resume', async t => {
  const f = await fixture(t), library = new SeriesAssetLibrary(f.projectRoot), series = await library.create('历史修订');
  const text = '医院老张与站台老张是两个人。', sourceFingerprint = 'a'.repeat(64);
  await library.archiveSource(series.seriesId, { sourceFingerprint, normalizedText: text,
    episodes: [{ episodeIndex: 7, scenes: [{ sceneIndex: 9, sourceSpan: { startByte: 0, endByte: Buffer.byteLength(text) } }] }] });
  const snapshot = { seriesId: series.seriesId, revision: 1, evidence: { old: { sourceFingerprint } } };
  const settings = { enabled: true, seriesId: series.seriesId, seasonNumber: 2 };
  const readContext = createHistoricalContextReader({ workspaceRoot: f.projectRoot, settings, snapshot });
  const historicalAuthority = { settings, snapshot, readContext };
  const input = { ...f, episodeIndex: 1, operationId: 'historical', categories: ['people'], reason: '历史资料否定两个老张是同一人',
    verifiedHistoricalContexts: [{ sourceKind: 'historical', sourceFingerprint, episodeIndex: 7, sceneIndex: 9, text }], historicalAuthority };
  const request = await requestEpisodeCandidateRepair(input);
  assert.deepEqual(request.sourceContexts, []);
  assert.equal(request.verifiedHistoricalContexts[0].text, text);
  assert.equal(request.verifiedHistoricalContexts[0].sourceKind, 'historical');
  assert.equal(request.historicalBinding.snapshotHash, jsonSha256(snapshot));
  assert.deepEqual(await requestEpisodeCandidateRepair({ ...input,
    historicalAuthority: { ...historicalAuthority, readContext: async () => assert.fail('resume uses its immutable verified text') } }), request);
  for (const bad of [
    { ...input, operationId: 'wrong-source', verifiedHistoricalContexts: [{ ...input.verifiedHistoricalContexts[0], sourceFingerprint: 'b'.repeat(64) }] },
    { ...input, operationId: 'invented-history', verifiedHistoricalContexts: [{ ...input.verifiedHistoricalContexts[0], text: '不存在的历史原文' }] },
    { ...input, operationId: 'wrong-span', verifiedHistoricalContexts: [{ ...input.verifiedHistoricalContexts[0], sourceSpan: { startByte: 1, endByte: 2 } }] },
    { ...input, operationId: 'no-series-authority', historicalAuthority: null },
    { ...input, operationId: 'off-series', historicalAuthority: { ...historicalAuthority, settings: { enabled: false } } }
  ]) await assert.rejects(requestEpisodeCandidateRepair(bad), { code: 'EPISODE_REPAIR_HISTORICAL_SOURCE_INVALID' });
  await assert.rejects(requestEpisodeCandidateRepair({ ...input, operationId: 'historical-as-current',
    verifiedHistoricalContexts: [], sourceContexts: input.verifiedHistoricalContexts }), { code: 'EPISODE_REPAIR_SOURCE_INVALID' });
  await assert.rejects(requestEpisodeCandidateRepair({ ...input, historicalAuthority: { ...historicalAuthority,
    snapshot: { ...snapshot, revision: 2 } } }), { code: 'EPISODE_REPAIR_OPERATION_CONFLICT' });
  const run = withRules(f.sharedAssetsRoot, nativeSessionFixture(outputFor(true)));
  const result = await runEpisodeCandidateRepair({ ...f, request, runEpisodeSession: async invocation => {
    assert.equal(invocation.candidateRepair.verifiedHistoricalContexts[0].text, text);
    assert.match(invocation.tasks.find(task => task.category === 'people').instruction, /历史补证只解释身份反证/);
    return run(invocation);
  } });
  assert.ok(result.episodeCandidateResults[0].candidates.every(candidate => candidate.sourceFingerprint === f.document.sourceFingerprint));
  const revision = await readEpisodeCandidateRevision(f.projectRoot, 1, f.document);
  assert.ok(revision.sourceEvidence.every(quote => !quote.text.includes(text)));
});

async function mergeFixture(t) {
  const f = await fixture(t);
  await extractEpisodeCandidates({ ...f, episodeIndex: 2, operationId: 'initial-two',
    runEpisodeSession: withRules(f.sharedAssetsRoot, nativeSessionFixture(task => task.category === 'narrative' ? { narrativeEvents: [] } : { entities: [] })) });
  await mkdir(screenplayPipelinePaths(f.projectRoot).coreferenceMergeBlocks, { recursive: true });
  await mkdir(join(f.projectRoot, 'cache/screenplay/.runtime/transactions'), { recursive: true });
  const blocks = await ensureMergeBlocks(f.projectRoot, f.document);
  return { ...f, mergeInput: { projectRoot: f.projectRoot, document: f.document, blockId: blocks[0].blockId,
    operationId: 'merge-repair', expectedPredecessor: null, expectedRunFence: blocks[0].runFence } };
}
const repairedResponse = (input, results) => ({ candidateRevisionReceiptHashes: input.candidateReceiptHashes.map(receipt => ({
  episodeIndex: receipt.episodeIndex, receiptHash: jsonSha256(results.find(result => result.episodeIndex === receipt.episodeIndex)) })),
  operations: results.flatMap(result => result.candidates).map(candidate => ({ type: 'group', category: candidate.category,
    candidateIds: [candidate.candidateId], referenceCandidateId: candidate.candidateId, identityCandidateId: candidate.candidateId,
    entityId: '', visualId: '', visualVersion: 0, decision: 'new', reviewReasons: [],
    inputFingerprint: input.inputFingerprint, rulesFingerprint: input.rules.fingerprint })) });
const performRepair = async (f, input, control) => {
  const request = await requestEpisodeCandidateRepair({ ...f, episodeIndex: 1, operationId: 'from-merge', categories: ['people'],
    reason: '跨集证据要求拆开两个老张', sourceContexts: [{ episodeIndex: 2, sceneIndex: 3 }], mergeBinding: {
      operationId: control.operationId, inputFingerprint: input.inputFingerprint, runFence: input.runFence,
      candidateReceiptHashes: input.candidateReceiptHashes } });
  return runEpisodeCandidateRepair({ ...f, request, episodeCandidateResults: input.episodeCandidateResults,
    runEpisodeSession: withRules(f.sharedAssetsRoot, nativeSessionFixture(outputFor(true))) });
};

test('outer merge rebinds only authoritative revised receipts and persists reduction against the new candidates', async t => {
  const f = await mergeFixture(t);
  let originalFingerprint;
  const runner = createMergeBlockRunner({ runMergeTurn: async (input, control) => {
    originalFingerprint = input.inputFingerprint;
    const repaired = await performRepair(f, input, control);
    return repairedResponse(input, repaired.episodeCandidateResults);
  } });
  const result = await runner(f.mergeInput);
  assert.equal(result.status, 'committed');
  const [partition] = await new MergePartitionStore(f.projectRoot).readCommittedChain();
  assert.notEqual(partition.inputFingerprint, originalFingerprint);
  assert.equal(partition.groups.length, 3);
  assert.equal(partition.candidateReceiptHashes[0].receiptHash, jsonSha256(await readEpisodeCandidateResult(f.projectRoot, 1, f.document)));
  await assert.rejects(requestEpisodeCandidateRepair({ ...f, episodeIndex: 1, operationId: 'after-publish', categories: ['people'], reason: '不得改发布内容' }),
    { code: 'EPISODE_REPAIR_ALREADY_PUBLISHED' });
});

test('crash after repair CURRENT and after rebound outer response recovers without repeating local extraction', async t => {
  for (const stop of ['after-current', 'after-turn']) {
    const f = await mergeFixture(t);
    let first = true, calls = 0;
    const runner = createMergeBlockRunner({
      recoverMatchingTurn: async ({ projectRoot, snapshot }) => resumeReconciledMatching(projectRoot, snapshot),
      mergeMaybeFault: async phase => { if (stop === 'after-turn' && phase === 'after_turn' && first) { first = false; throw new Error('crash after rebound response'); } },
      runMergeTurn: async (input, control) => {
        calls++;
        const repaired = await performRepair(f, input, control);
        if (stop === 'after-current' && first) { first = false; throw Object.assign(new Error('crash after current'), { outcomeUnknown: true }); }
        return repairedResponse(input, repaired.episodeCandidateResults);
      }
    });
    await assert.rejects(runner(f.mergeInput));
    const snapshot = await readMergeExecutionSnapshot(f.projectRoot, f.mergeInput.blockId);
    assert.equal(snapshot.stage, stop === 'after-current' ? 'turn_started' : 'turn_returned');
    if (stop === 'after-turn') assert.equal(snapshot.candidateRebindings.length, 1);
    assert.equal((await runner(f.mergeInput)).status, 'committed');
    assert.equal(calls, stop === 'after-current' ? 2 : 1);
    assert.equal((await readEpisodeCandidateRevision(f.projectRoot, 1, f.document)).state.semanticReworkRounds, 1);
  }
});

test('outer candidate handoff rejects altered receipt hashes before partition publication', async t => {
  const f = await mergeFixture(t);
  const runner = createMergeBlockRunner({ runMergeTurn: async (input, control) => {
    const repaired = await performRepair(f, input, control), response = repairedResponse(input, repaired.episodeCandidateResults);
    response.candidateRevisionReceiptHashes[0].receiptHash = 'f'.repeat(64);
    return response;
  } });
  await assert.rejects(runner(f.mergeInput), { code: 'MERGE_CANDIDATE_REVISION_INVALID' });
  assert.deepEqual(await new MergePartitionStore(f.projectRoot).readCommittedChain(), []);
});

async function publicRepairScenario(t, retryRepair = false, retryImportance = false) {
  const root = await mkdtemp(join(tmpdir(), 'ka-public-local-repair-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const engineRoot = join(root, 'engine');
  await installScreenplayAgentPromptFixtures(engineRoot);
  const workspace = createSoftwareWorkspace({ softwareRoot: join(root, 'software'), engineRoot });
  let requested = false, repairChildren = 0, originalChildren = 0, importanceCalls = 0;
  let failingRepair = retryRepair;
  let failingImportance = retryImportance;
  const supervisor = createScreenplayPipelineSupervisor({ workspace,
    runEpisodeSession: nativeSessionFixture((task, input) => {
      if (input.candidateRepair) { repairChildren++; return failingRepair ? {} : outputFor(true)(task, input); }
      originalChildren++;
      const output = input.episodeIndex === 1 ? outputFor(false)(task, input)
        : task.category === 'narrative' ? { narrativeEvents: [] } : { entities: [] };
      if (task.category === 'people' && input.episodeIndex === 1) output.entities[0].evidence = [station, hospital];
      return output;
    }),
    runMergeTurn: async input => {
      if (input.phase === 'association_coverage') {
        const response = coverageAnswerFixture(input);
        const focus = input.focus.find(item => item.candidateId === 'CAND-EP0001-CHAR-0001');
        if ((!requested || failingRepair) && focus) {
          assert.ok(focus.clueIds.length, 'repair fixture requires a supplied original clue');
          requested = true;
          Object.assign(response.results[0], { status: 'needs_context', reason: '单集同名人物混在一个候选，需要分别保留两次出场',
            candidateRepairRequests: [{ episodeIndex: 1, candidateIds: [focus.candidateId],
              reason: '依据站台与医院原文拆开两个老张', clueIds: focus.clueIds }] });
        }
        return response;
      }
      if (input.forms) {
        importanceCalls++;
        if (failingImportance) throw Object.assign(new Error('known importance failure after candidate CURRENT advanced'), { code: 'TEST_IMPORTANCE_FAILED' });
        return { assessments: input.forms.map(form => ({ formId: form.formId, status: 'assessed', level: 'general',
          reason: '保留各自来源', tags: [], focus: '', evidenceIds: form.evidenceIds })), links: [], requestedSceneIds: [] };
      }
      return resolutionAnswerFixture(input, task => ({ operations: task.candidates.map(candidate => ({ type: 'group',
        category: candidate.category, candidateIds: [candidate.candidateId], referenceCandidateId: candidate.candidateId,
        identityCandidateId: candidate.candidateId, decision: 'new', entityId: '', visualId: '', visualVersion: 0, reviewReasons: [] })) }));
    }
  });
  const { projectId } = await supervisor.createProject({ displayName: '局部修订闭环', screenplay: { filename: 'repair.txt',
    buffer: Buffer.from('第一集\n第1场 站台\n老张拿着车票。\n第2场 医院\n老张坐在病床旁。\n第二集\n第1场 会议室\n站台的老张与医院的老张不是同一个人。') } });
  const frozen = await supervisor.start({ projectId });
  for (const episodeIndex of [1, 2]) await supervisor.extractEpisode({ projectId, episodeIndex, operationId: `extract-${episodeIndex}` });
  const mergeRequest = { projectId, operationId: 'merge-with-repair', expectedPredecessor: null,
    expectedRunFence: frozen.mergeBlocks[0].runFence };
  if (retryRepair || retryImportance) {
    await assert.rejects(supervisor.mergeFirstBlock(mergeRequest), { code: 'MERGE_BLOCK_BLOCKED' });
    assert.equal(repairChildren, retryRepair ? 6 : 1);
    const block = (await supervisor.getStatus({ projectId })).mergeBlocks[0];
    await supervisor.pause({ projectId, operationId: 'pause-failed-candidate-repair' });
    const continued = await supervisor.continue({ projectId, operationId: 'continue-failed-candidate-repair' });
    mergeRequest.expectedRunFence = continued.run.runFence;
    const retry = { projectId, blockId: block.blockId, operationId: 'grant-repair-through-public-api', expectedAttemptHash: block.attemptRevision };
    assert.equal((await supervisor.retryBlockedMerge(retry)).replayed, false);
    assert.equal((await supervisor.retryBlockedMerge(retry)).replayed, true);
    failingRepair = false;
    failingImportance = false;
  }
  const result = await supervisor.mergeFirstBlock(mergeRequest);
  assert.equal(result.status, 'committed');
  assert.equal(requested, true);
  assert.equal(originalChildren, 8);
  assert.equal(repairChildren, retryRepair ? 7 : 1);
  assert.ok(importanceCalls > 0);
  const project = await workspace.getProject(projectId);
  const [partition] = await new MergePartitionStore(project.projectRoot).readCommittedChain();
  assert.equal(partition.groups.length, 3);
}
test('public supervisor coverage request repairs candidates through the native parent and completes matching plus importance', t => publicRepairScenario(t));
test('public blocked merge retry after pause/continue grants the original failed repair exactly one and resumes retained native receipts', t => publicRepairScenario(t, true));
test('public pause/continue after revised CURRENT and importance failure preserves the old merge basis and proves revised receipts', t => publicRepairScenario(t, false, true));

test('new repair IDs inherit the two-round limit and cannot grant semantic work or discard exact evidence', async t => {
  const f = await fixture(t);
  for (const id of ['one', 'two']) {
    const request = await requestEpisodeCandidateRepair({ ...f, episodeIndex: 1, operationId: id, categories: ['people'], reason: '核对老张' });
    await runEpisodeCandidateRepair({ ...f, request, runEpisodeSession: withRules(f.sharedAssetsRoot, nativeSessionFixture(outputFor(true))) });
  }
  const request = await requestEpisodeCandidateRepair({ ...f, episodeIndex: 1, operationId: 'three', categories: ['people'], reason: '再核对老张' });
  await assert.rejects(runEpisodeCandidateRepair({ ...f, request, runEpisodeSession: async () => assert.fail('no additional semantic round') }),
    { code: 'EPISODE_SEMANTIC_REWORK_EXHAUSTED' });
  await assert.rejects(requestEpisodeCandidateRepair({ ...f, episodeIndex: 1, operationId: 'invented', categories: ['people'], reason: '虚构补证',
    sourceContexts: [{ episodeIndex: 2, sceneIndex: 3, text: '原文没有这句话' }] }), { code: 'EPISODE_CANDIDATE_OCCURRENCE_FACT_INVALID' });
});
