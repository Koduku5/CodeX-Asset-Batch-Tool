import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, readFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pageSchema } from '../src/server/prompt-branch-classification/contracts.mjs';
import { createPromptBranchSdkRunner } from '../src/server/prompt-branch-classification/sdk-runner.mjs';
import { compileFinalBuiltinPrompt } from '../engine/scripts/lib/image-job/final-request.mjs';

const defer = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
const good = () => ({ selectedConditionModuleIds: ['human'], placeholderValues: { slot_1: '暖光', slot_2: '深灰背景' } });
const page = (key = '角色:CHAR-001') => {
  const item = { key, assetName: '小明（校服）', candidates: [{ id: 'human' }],
    placeholderPlan: [
      { field: 'Lighting', occurrence: 1, marker: '【由 Agent 填写】', instruction: '光线' },
      { field: 'Lighting', occurrence: 2, marker: '【由 Agent 填写】', instruction: '背景' }
    ] };
  return { page: Number(key.split('-').at(-1)) || 1, items: [item], outputSchema: pageSchema([item]) };
};
function session(pages = [page()]) {
  const saved = [];
  return { pendingReferenceAnalyses: [], pendingPages: pages, pages, saved,
    referenceObservationsForPage: () => [],
    saveReferenceAnalysis: async () => { throw new Error('unexpected reference'); },
    validatePageResult: (_, value) => value.assignments,
    savePageResult: async (selected, value) => { saved.push({ key: selected.items[0].key, value }); return value; }
  };
}
async function* success(value = good()) {
  yield { type: 'thread.started', thread_id: 'sdk-thread' };
  yield { type: 'turn.started' };
  yield { type: 'item.completed', item: { id: 'json', type: 'agent_message', text: JSON.stringify(value) } };
  yield { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } };
}
const harness = (events = () => success(), options = {}) => {
  const calls = [];
  const runner = createPromptBranchSdkRunner({
    assertRuntimeAvailable: async () => {},
    readRuntimeConfig: async () => ({ model: 'configured-model', reasoningEffort: 'high' }),
    createCodex: async () => ({ startThread(threadOptions) {
      const call = { threadOptions, index: calls.length };
      calls.push(call);
      return { async runStreamed(input, turnOptions) {
        Object.assign(call, { input, turnOptions });
        return { events: events(call) };
      } };
    } }), ...options
  });
  return { calls, runner };
};

test('saved processing speed controls SDK preparation concurrency without changing automatic retries', async () => {
  for (const concurrency of [1, 2, 3]) {
    let active = 0, peak = 0;
    const { runner, calls } = harness(async function* () {
      peak = Math.max(peak, ++active);
      try {
        await new Promise(resolve => setTimeout(resolve, 10));
        yield* success();
      } finally { active--; }
    }, {
      readRuntimeConfig: async () => ({ model: 'configured-model', reasoningEffort: 'low', analysisConcurrency: concurrency })
    });
    const result = await runner.run({ session: session(Array.from({ length: 4 }, (_, i) => page(`角色:CHAR-${i + 1}`))) });
    assert.equal(peak, concurrency);
    assert.equal(calls.length, 4);
    assert.equal(result.pageResults.length, 4);
  }
});

test('SDK selects branches and fills fixed slots; host restores identity and compiles the final prompt', async () => {
  const { runner, calls } = harness();
  const state = session();
  const result = await runner.run({ session: state });
  assert.equal(result.attemptCount, 1);
  assert.equal(result.pageResults.length, 1);
  const { threadOptions, input, turnOptions } = calls[0];
  assert.equal(threadOptions.model, 'configured-model');
  assert.equal(threadOptions.modelReasoningEffort, 'high');
  assert.equal(threadOptions.threadSource, 'exec');
  assert.equal(threadOptions.sandboxMode, 'read-only');
  assert.equal(threadOptions.approvalPolicy, 'never');
  assert.equal(threadOptions.webSearchMode, 'disabled');
  assert.equal(threadOptions.networkAccessEnabled, false);
  assert.deepEqual(Object.keys(turnOptions.outputSchema.properties), ['selectedConditionModuleIds', 'placeholderValues']);
  assert.equal(turnOptions.outputSchema.additionalProperties, false);
  assert.deepEqual(turnOptions.outputSchema.properties.placeholderValues.required, ['slot_1', 'slot_2']);
  assert.doesNotMatch(input[0].text, /此任务由|请勿在 Codex|claim=/u);
  const assignment = state.saved[0].value[0];
  assert.equal(assignment.key, '角色:CHAR-001');
  assert.deepEqual(assignment.placeholderValues.map((x) => x.occurrence), [1, 2]);
  const prompt = compileFinalBuiltinPrompt({ status: 'configured',
    agentPlaceholderContract: { items: page().items[0].placeholderPlan },
    fields: [{ label: 'Lighting', value: '【由 Agent 填写】 / 【由 Agent 填写】' }]
  }, assignment.placeholderValues);
  assert.match(prompt.prompt, /暖光/u);
  assert.match(prompt.prompt, /深灰背景/u);
  await assert.rejects(access(threadOptions.workingDirectory), { code: 'ENOENT' });
});

test('tool attempts are aborted and retried in a fresh SDK thread, never saved', async () => {
  let closed = false;
  const { runner, calls } = harness(async function* ({ index, turnOptions }) {
    if (index === 0) {
      try { yield { type: 'item.started', item: { type: 'command_execution', id: 'forbidden' } }; }
      finally { assert.equal(turnOptions.signal.aborted, true); closed = true; }
      return;
    }
    assert.equal(closed, true);
    yield* success();
  });
  const state = session();
  const result = await runner.run({ session: state });
  assert.equal(result.toolRetryCount, 1);
  assert.equal(calls.length, 2);
  assert.equal(state.saved.length, 1);
});

test('malformed, extra, missing, unknown and incomplete outputs never become queue assignments', async (t) => {
  const cases = [
    ['extra metadata', () => success({ ...good(), key: 'forged' })],
    ['missing slot', () => success({ ...good(), placeholderValues: { slot_1: '光' } })],
    ['extra slot', () => success({ ...good(), placeholderValues: { ...good().placeholderValues, slot_3: 'extra' } })],
    ['unknown branch', () => success({ ...good(), selectedConditionModuleIds: ['invented'] })],
    ['invalid JSON', async function* () {
      yield { type: 'item.completed', item: { type: 'agent_message', id: 'x', text: '{' } };
      yield { type: 'turn.completed' };
    }],
    ['missing completed', async function* () {
      yield { type: 'item.completed', item: { type: 'agent_message', id: 'x', text: JSON.stringify(good()) } };
    }],
    ['empty turn', async function* () { yield { type: 'turn.completed' }; }],
    ['failed turn', async function* () { yield { type: 'turn.failed', error: { message: 'provider rejected' } }; }],
    ['multiple results', async function* () {
      yield { type: 'item.completed', item: { type: 'agent_message', id: 'x', text: JSON.stringify(good()) } };
      yield* success();
    }]
  ];
  for (const [name, events] of cases) await t.test(name, async () => {
    const { runner, calls } = harness(events);
    const state = session();
    const result = await runner.run({ session: state });
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0].key, '角色:CHAR-001');
    assert.equal(result.failures[0].outcome, 'classification_failed');
    assert.equal(calls.length, 2);
    assert.deepEqual(state.saved, []);
  });
});

test('caller cancellation drains all streams and saves no incomplete result', async () => {
  const entered = defer();
  let active = 0;
  let closed = 0;
  const { runner, calls } = harness(async function* ({ turnOptions }) {
    active += 1;
    if (active === 2) entered.resolve();
    try {
      await new Promise((_, reject) => turnOptions.signal.addEventListener('abort', () => reject(turnOptions.signal.reason), { once: true }));
    } finally { closed += 1; }
  });
  const controller = new AbortController();
  const state = session([page(), page('角色:CHAR-002')]);
  const running = runner.run({ session: state, signal: controller.signal });
  await entered.promise;
  controller.abort();
  await assert.rejects(running, { code: 'CODEX_CLASSIFICATION_ABORTED' });
  assert.equal(closed, 2);
  assert.equal(calls.length, 2);
  assert.deepEqual(state.saved, []);
});

test('persistence failure aborts and drains siblings before service may roll back', async () => {
  const started = defer();
  let siblingClosed = false;
  const { runner, calls } = harness(async function* ({ index, turnOptions }) {
    if (index === 0) { await started.promise; yield* success(); return; }
    started.resolve();
    try {
      await new Promise((_, reject) => turnOptions.signal.addEventListener('abort', () => reject(turnOptions.signal.reason), { once: true }));
    } finally { siblingClosed = true; }
  });
  const state = session([page(), page('角色:CHAR-002')]);
  const diskError = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  state.savePageResult = async () => { throw diskError; };
  await assert.rejects(runner.run({ session: state }), (error) => error === diskError);
  assert.equal(siblingClosed, true);
  assert.equal(calls.length, 2, 'storage failure must not trigger another model call');
});

test('completed events are drained before persistence; fatal process exit rejects the output', async () => {
  const state = session();
  const { runner } = harness(async function* () {
    yield* success();
    assert.equal(state.saved.length, 0);
    throw new Error('process exit failed');
  });
  const result = await runner.run({ session: state });
  assert.equal(result.failures.length, 1);
  assert.deepEqual(state.saved, []);
});

test('bounded concurrency preserves page order and only dispatches pending pages', async () => {
  let active = 0;
  let maximum = 0;
  const { runner, calls } = harness(async function* () {
    active += 1;
    maximum = Math.max(active, maximum);
    try { await new Promise((done) => setImmediate(done)); yield* success(); } finally { active -= 1; }
  }, { pageConcurrency: 2 });
  const state = session(Array.from({ length: 7 }, (_, i) => page(`角色:CHAR-${i + 1}`)));
  state.pendingPages = state.pages.slice(2);
  const result = await runner.run({ session: state });
  assert.equal(maximum, 2);
  assert.equal(calls.length, 5);
  assert.deepEqual(result.pageResults.map((x) => x[0].key), state.pendingPages.map((x) => x.items[0].key));
});

test('reference images use a frozen SDK local_image copy; saved observations precede dependent filling', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-sdk-references-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'reference.png');
  const bytes = Buffer.from('frozen image bytes');
  await writeFile(source, bytes);
  const fingerprint = 'f'.repeat(64);
  const state = session();
  state.pendingPages[0].items[0].referenceAnalysisFingerprint = fingerprint;
  state.pendingReferenceAnalyses = [{ fingerprint, referenceSha256: [createHash('sha256').update(bytes).digest('hex')], localImagePaths: [source] }];
  let observations = [];
  state.referenceObservationsForPage = () => observations;
  state.saveReferenceAnalysis = async (_, result) => { observations = result.observations; return result; };
  const { runner, calls } = harness(async function* ({ index, input }) {
    if (index === 0) {
      assert.equal(input[1].type, 'local_image');
      assert.notEqual(input[1].path, source);
      await writeFile(source, 'changed after snapshot');
      assert.deepEqual(await readFile(input[1].path), bytes);
      yield* success({ observations: ['黑色衣服'] });
    } else {
      assert.match(input[0].text, /黑色衣服/u);
      yield* success();
    }
  });
  const result = await runner.run({ session: state });
  assert.equal(calls.length, 2);
  assert.equal(result.referenceResults.length, 1);
  assert.equal(state.saved.length, 1);
  await assert.rejects(access(calls[0].input[1].path), { code: 'ENOENT' });
});

test('oversized input and cancelled calls are rejected before any SDK thread starts', async () => {
  const { runner, calls } = harness();
  const state = session();
  state.pendingPages[0].items[0].notes = '中'.repeat(400_000);
  await assert.rejects(runner.run({ session: state }), { code: 'CODEX_CLASSIFICATION_INLINE_INPUT_TOO_LARGE' });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(runner.run({ session: session(), signal: controller.signal }), { code: 'CODEX_CLASSIFICATION_ABORTED' });
  assert.equal(calls.length, 0);
});

test('failed reference analysis skips only its dependent assets', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-sdk-reference-failed-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'reference.png');
  const bytes = Buffer.from('fixed reference');
  await writeFile(source, bytes);
  const fingerprint = 'a'.repeat(64);
  const state = session([page(), page('角色:CHAR-002')]);
  state.pendingPages[0].items[0].referenceAnalysisFingerprint = fingerprint;
  state.pendingReferenceAnalyses = [{ fingerprint, localImagePaths: [source], referenceSha256: [createHash('sha256').update(bytes).digest('hex')] }];
  const { runner, calls } = harness(async function* ({ index }) {
    if (index < 2) yield { type: 'turn.failed', error: { message: 'reference failed' } };
    else yield* success();
  });
  const result = await runner.run({ session: state });
  assert.equal(calls.length, 3);
  assert.equal(result.failures.length, 2);
  assert.deepEqual(state.saved.map((value) => value.key), ['角色:CHAR-002']);
});

test('changed reference contents are rejected before SDK dispatch', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ka-sdk-reference-changed-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'reference.png');
  await writeFile(source, 'new content');
  const state = session();
  state.pendingReferenceAnalyses = [{ fingerprint: 'a'.repeat(64), localImagePaths: [source], referenceSha256: ['b'.repeat(64)] }];
  const { runner, calls } = harness();
  await assert.rejects(runner.run({ session: state }), { code: 'CODEX_CLASSIFICATION_REFERENCE_FINGERPRINT_CHANGED' });
  assert.equal(calls.length, 0);
});
