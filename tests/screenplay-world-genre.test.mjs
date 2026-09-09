import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { generateWorldOverview } from '../src/server/screenplay-pipeline/world-overview-service.mjs';
import { WorldOverviewStore } from '../src/server/screenplay-pipeline/world-overview-store.mjs';
import { worldModelCapabilityFingerprint } from '../src/server/screenplay-pipeline/world-overview-contracts.mjs';
import { readScreenplayAgentPrompt, BUNDLED_SCREENPLAY_PROMPT_ROOT } from '../src/server/screenplay-pipeline/agent-prompt-resource.mjs';

const fixture = async t => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'ka-world-genre-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const capability = { model: 'user-model', contractRevision: 'fixture', tokenizerFingerprint: 'c'.repeat(64),
    contextWindowTokens: 100000, outputReservationTokens: 1000 };
  capability.capabilityFingerprint = worldModelCapabilityFingerprint(capability);
  return { projectRoot, operationId: 'initial-world', document: { normalizedText: '现代校园，苏宇十八岁。', sourceFingerprint: 'a'.repeat(64) },
    worldTargetModel: capability.model, resolveWorldModelCapability: async () => capability,
    measureWorldInvocation: async () => ({ model: capability.model, capabilityFingerprint: capability.capabilityFingerprint, certainty: 'upper_bound', inputTokensUpperBound: 1000 }),
    readWorldPrompt: () => readScreenplayAgentPrompt({ sharedAssetsRoot: BUNDLED_SCREENPLAY_PROMPT_ROOT, task: 'world' }),
    generationTarget: { store: new WorldOverviewStore(projectRoot), approved: { sealId: randomUUID(), sealHash: 'b'.repeat(64),
      sourceFingerprint: 'a'.repeat(64), sourceDraft: {}, assets: [], occurrenceFacts: [] } } };
};

test('request rejections and model failures share six attempts and persist the same short world for downstream use', async t => {
  const args = await fixture(t), attempts = [];
  const result = await generateWorldOverview({ ...args, runWorldTurn: async input => {
    attempts.push(input.attempt);
    assert.match(input.prompt, /题材与时代基调/);
    assert.equal(input.taskData.normalizedScreenplay, args.document.normalizedText);
    if (input.attempt <= 2) throw Object.assign(new Error('network unavailable before dispatch'), { code: 'APP_SERVER_RPC_ERROR', outcomeUnknown: false });
    const identity = { threadId: `world-${input.attempt}`, turnId: `turn-${input.attempt}`, threadMode: 'new_thread' };
    await input.recordInvocationIdentity(identity);
    return { ...identity, status: input.attempt < 6 ? 'failed' : 'completed', toolCalls: [],
      output: input.attempt < 6 ? null : { genre: '现代都市', content: '现代都市校园题材。' } };
  } });
  assert.deepEqual(attempts, [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(result, { genre: '现代都市', content: '现代都市校园题材。' });
  const saved = await args.generationTarget.store.readCurrent();
  assert.equal(saved.content, result.content);
  assert.equal(saved.genre, result.genre);
});

test('six confirmed request failures retire without invented turn IDs; continuing grants five attempts', async t => {
  const args = await fixture(t); let calls = 0;
  const runWorldTurn = async () => { calls++; throw Object.assign(new Error('network unavailable'), { code: 'APP_SERVER_RPC_ERROR', outcomeUnknown: false }); };
  await assert.rejects(generateWorldOverview({ ...args, runWorldTurn }), { code: 'APP_SERVER_RPC_ERROR' });
  assert.equal(calls, 6);
  const terminal = await args.generationTarget.store.readTerminalForOperation({ operationId: args.operationId,
    sourceFingerprint: args.document.sourceFingerprint, sourceSeal: { sealId: args.generationTarget.approved.sealId,
      sealHash: args.generationTarget.approved.sealHash }, model: args.worldTargetModel });
  assert.equal(terminal.invocation, null);
  await assert.rejects(generateWorldOverview({ ...args, runWorldTurn }));
  assert.equal(calls, 6);
  await assert.rejects(generateWorldOverview({ ...args, operationId: 'explicit-continue',
    generationTarget: { ...args.generationTarget, attemptLimit: 5 }, runWorldTurn }));
  assert.equal(calls, 11);
});

test('an uncertain dispatch keeps its transaction and never starts a replacement', async t => {
  const args = await fixture(t); let calls = 0;
  const runWorldTurn = async () => { calls++; throw Object.assign(new Error('reply lost'), { outcomeUnknown: true }); };
  await assert.rejects(generateWorldOverview({ ...args, runWorldTurn }), { outcomeUnknown: true });
  await assert.rejects(generateWorldOverview({ ...args, runWorldTurn, reconcileWorldOperation: async () => ({ status: 'unknown' }) }),
    { code: 'WORLD_OVERVIEW_INVOCATION_OUTCOME_UNKNOWN' });
  assert.equal(calls, 1);
});
