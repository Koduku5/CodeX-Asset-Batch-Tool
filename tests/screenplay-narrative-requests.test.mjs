import test from 'node:test';
import assert from 'node:assert/strict';
import { assessNarrativeForms } from '../src/server/screenplay-pipeline/narrative-assessment.mjs';
import { grantNarrativeRetries } from '../src/server/screenplay-pipeline/narrative-recovery.mjs';
import { screenplayPipelinePaths } from '../src/server/screenplay-pipeline/contracts.mjs';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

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
    persistence.saved.set(key, { ...value, failureLimit: value.failureLimit + 1, retryRequests: ['user-continue'] });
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

test('persisted importance continuation grants one attempt per failed family and preserves successful work', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ka-narrative-manual-once-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const checkpoints = join(dirname(screenplayPipelinePaths(root).formalAssets), 'narrative', 'checkpoints');
  await mkdir(checkpoints, { recursive: true });
  const readCheckpoint = async key => {
    try { return JSON.parse(await readFile(join(checkpoints, `${key}.json`), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  };
  const writeCheckpoint = (key, value) => writeFile(join(checkpoints, `${key}.json`), JSON.stringify(value));
  let leftCalls = 0, rightCalls = 0, rootCalls = 0;
  let failing = true;
  const runTurn = async input => {
    if (input.forms.length === 4) { rootCalls++; throw capacity(); }
    if (input.forms[0].name === '人物3') {
      rightCalls++;
      if (failing) throw new Error('known failure');
    } else leftCalls++;
    return answer(input);
  };
  const run = () => assessNarrativeForms({ ...source(), readCheckpoint, writeCheckpoint, runTurn });
  await assert.rejects(run(), { retriesExhausted: true });
  assert.equal(rightCalls, 5);
  await grantNarrativeRetries(root, 'manual-once');
  await grantNarrativeRetries(root, 'manual-once');
  await assert.rejects(run(), { retriesExhausted: true });
  assert.equal(rightCalls, 6);
  await grantNarrativeRetries(root, 'manual-once');
  await assert.rejects(run(), { retriesExhausted: true });
  assert.equal(rightCalls, 6);
  await grantNarrativeRetries(root, 'manual-next');
  failing = false;
  assert.equal((await run()).assessments.length, 4);
  assert.equal(rightCalls, 7);
  assert.equal(leftCalls, 1);
  assert.equal(rootCalls, 1);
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
