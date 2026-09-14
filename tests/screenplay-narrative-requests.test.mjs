import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assessNarrativeForms } from '../src/server/screenplay-pipeline/narrative-assessment.mjs';
import { grantNarrativeRetries } from '../src/server/screenplay-pipeline/narrative-recovery.mjs';

const source = () => ({ sourceFingerprint: 'a'.repeat(64),
  forms: [1, 2, 3, 4].map(i => ({ formId: `form-${i}`, entityId: `entity-${i}`, name: `人物${i}`, evidenceIds: [`quote-${i}`] })),
  events: [1, 2, 3, 4].map(i => ({ eventId: `event-${i}`, entityIds: [`entity-${i}`], episodeIndex: i, summary: `事件${i}`, participants: [], evidenceIds: [`quote-${i}`] })),
  evidence: [1, 2, 3, 4].map(i => ({ evidenceId: `quote-${i}`, text: `人物${i}出现。`, location: `第${i}集` })),
  sceneDirectory: [], readScenes: async () => [], prompt: '依据完整剧情和原文评估。', maximumConcurrentTasks: 2 });
const answer = input => ({ assessments: input.forms.map(form => ({ formId: form.formId, status: 'assessed', level: 'general',
  reason: '原文支持', tags: [], focus: '', evidenceIds: [form.evidenceIds[0]] })), links: [], requestedSceneIds: [] });
const store = () => {
  const saved = new Map();
  return { saved, readCheckpoint: async key => structuredClone(saved.get(key) ?? null),
    writeCheckpoint: async (key, value) => { saved.set(key, structuredClone(value)); } };
};
const capacity = () => Object.assign(new Error('maximum context length exceeded'), { code: 'context_length_exceeded', outcomeUnknown: false });
const localCapacity = () => Object.assign(new Error('Codex App Server request exceeds the JSONL line safety limit'), {
  code: 'APP_SERVER_OUTBOUND_LINE_TOO_LARGE', outcomeUnknown: false });

test('local outbound rejection splits once without spending model retries or dropping global plot', async () => {
  const persistence = store(); let calls = 0;
  const options = { ...source(), ...persistence, runTurn: async input => {
    calls++;
    assert.equal(input.events.length, 4);
    assert.equal(input.evidence.length, 4);
    if (input.forms.length > 1) throw localCapacity();
    return answer(input);
  } };
  const result = await assessNarrativeForms(options);
  assert.equal(result.assessments.length, 4);
  assert.equal(calls, 7, 'one rejection per split and four successful leaves');
  assert.ok([...persistence.saved].filter(([key]) => key.endsWith('-retry')).every(([, value]) => value.failures === 0));
  await assessNarrativeForms(options);
  assert.equal(calls, 7, 'saved split plan and completed leaves replay without new calls');
});

test('indivisible local outbound rejection stops immediately with capacity error, never six identical retries', async () => {
  const input = source(); let calls = 0;
  await assert.rejects(assessNarrativeForms({ ...input, forms: input.forms.slice(0, 1), runTurn: async () => {
    calls++; throw localCapacity();
  } }), { code: 'APP_SERVER_OUTBOUND_LINE_TOO_LARGE' });
  assert.equal(calls, 1);
});

test('legacy misclassified size receipts survive manual retry and split without resending the rejected request', async () => {
  const persistence = store();
  await assert.rejects(assessNarrativeForms({ ...source(), ...persistence, runTurn: async () => {
    throw new Error('legacy unclassified failure');
  } }), { retriesExhausted: true });
  const legacy = { code: localCapacity().code, message: localCapacity().message, outcomeUnknown: false, capacity: false };
  for (const [key, value] of persistence.saved) {
    if (key.endsWith('-request')) value.failure = legacy;
    if (key.endsWith('-retry')) { value.lastError = legacy; value.failureLimit++; value.retryRequests.push('continue-once'); }
  }
  const receipts = [...persistence.saved].filter(([key]) => key.endsWith('-request')).map(([key, value]) => [key, structuredClone(value)]);
  let calls = 0;
  const result = await assessNarrativeForms({ ...source(), ...persistence, runTurn: async input => {
    calls++; assert.equal(input.forms.length, 2); assert.equal(input.retryFeedback, undefined);
    return answer(input);
  } });
  assert.equal(result.assessments.length, 4); assert.equal(calls, 2);
  for (const [key, value] of receipts) assert.deepEqual(persistence.saved.get(key), value);
  for (const [key, value] of persistence.saved) if (key.endsWith('-retry')) {
    assert.equal(value.failures, 6); assert.equal(value.failureLimit, 7); assert.equal(value.chargedRequests.length, 6);
  }
});

test('explicit narrative continue grants exactly one attempt and is idempotent', async t => {
  const root = await mkdtemp(join(tmpdir(), 'narrative-continue-once-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'cache/screenplay/narrative/checkpoints');
  await mkdir(directory, { recursive: true });
  const path = join(directory, 'a'.repeat(64) + '-retry.json');
  const before = { protocolVersion: 1, failures: 6, failureLimit: 6, retryRequests: [], chargedRequests: ['original'] };
  await writeFile(path, JSON.stringify(before));
  await grantNarrativeRetries(root, 'continue-once');
  await grantNarrativeRetries(root, 'continue-once');
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { ...before, failureLimit: 7, retryRequests: ['continue-once'] });
});

test('only actual capacity rejection splits assets, preserving full plot, N concurrency and successful results on resume', async () => {
  const persistence = store(); let active = 0, peak = 0, rootCalls = 0, leftCalls = 0, rightCalls = 0;
  let failRight = true;
  const runTurn = async input => {
    assert.equal(input.events.length, 4); assert.equal(input.evidence.length, 4);
    if (input.forms.length === 4) { rootCalls++; throw capacity(); }
    const right = input.forms[0].name === '人物3';
    active++; peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 5));
    active--;
    if (right) { rightCalls++; if (failRight) throw Object.assign(new Error('网络错误'), { outcomeUnknown: false }); }
    else leftCalls++;
    return answer(input);
  };
  await assert.rejects(assessNarrativeForms({ ...source(), ...persistence, runTurn }), { retriesExhausted: true });
  assert.equal(rootCalls, 1); assert.equal(leftCalls, 1); assert.equal(rightCalls, 5, 'capacity failure already consumed one of six attempts per form');
  assert.equal(peak, 2);
  failRight = false;
  for (const [key, value] of persistence.saved) if (key.endsWith('-retry') && value.failures === value.failureLimit) {
    persistence.saved.set(key, { ...value, failureLimit: value.failureLimit + 5, retryRequests: ['user-continue'] });
  }
  const result = await assessNarrativeForms({ ...source(), ...persistence, runTurn });
  assert.equal(result.assessments.length, 4); assert.equal(rootCalls, 1); assert.equal(leftCalls, 1); assert.equal(rightCalls, 6);
});

test('ordinary failures do not cause capacity splitting, never exceed first plus five retries, and stop queued work', async () => {
  let calls = 0;
  await assert.rejects(assessNarrativeForms({ ...source(), runTurn: async input => {
    calls++; assert.equal(input.forms.length, 4); throw new Error('网络错误');
  } }), { retriesExhausted: true });
  assert.equal(calls, 6, 'in-memory direct callers also have a real persistent-in-call budget');
});

test('unknown outcome retains the exact receipt and forbids replacement until recovered', async () => {
  const persistence = store(); let calls = 0, original;
  const runTurn = async (input, control) => {
    calls++; original = answer(input);
    await control.recordThreadIdentity({ threadId: 'original-thread' });
    await control.recordDispatchIntent({ threadId: 'original-thread' });
    await control.recordInvocationIdentity({ threadId: 'original-thread', turnId: 'original-turn' });
    throw Object.assign(new Error('连接中断'), { outcomeUnknown: true });
  };
  for (let i = 0; i < 2; i++) await assert.rejects(assessNarrativeForms({ ...source(), ...persistence, runTurn }), { outcomeUnknown: true });
  assert.equal(calls, 1);
  const [key, receipt] = [...persistence.saved].find(([key]) => key.endsWith('-request'));
  assert.equal(receipt.pending.turnId, 'original-turn');
  persistence.saved.set(key, { ...receipt, identity: receipt.pending, pending: null, output: original });
  assert.equal((await assessNarrativeForms({ ...source(), ...persistence, runTurn })).assessments.length, 4);
  assert.equal(calls, 1);
});

test('a changed runtime configuration cannot reuse an old physical receipt', async () => {
  const persistence = store(); let calls = 0;
  for (const reasoningEffort of ['low', 'medium']) await assessNarrativeForms({ ...source(), ...persistence,
    runtimeConfig: { model: 'fixture', reasoningEffort }, runTurn: async input => { calls++; return answer(input); } });
  assert.equal(calls, 2);
});

test('an indivisible full-plot capacity failure still consumes exactly the normal retry allowance', async () => {
  const input = source(); let calls = 0;
  await assert.rejects(assessNarrativeForms({ ...input, forms: input.forms.slice(0, 1),
    runTurn: async () => { calls++; throw capacity(); } }), { retriesExhausted: true });
  assert.equal(calls, 6);
});
