import assert from 'node:assert/strict';
import test from 'node:test';

import { runAssetExtractionAction } from '../src/server/codex-agent/asset-extraction-action.mjs';


const descriptor = (itemId, stage = 'observation') => ({
  itemId,
  inputSha256: 'a'.repeat(64),
  status: 'PENDING',
  prompt: `${stage}:${itemId}`,
  outputSchema: { type: 'object' },
  sdkOutputSchema: { type: 'object' }
});

const attempt = (payloadSha256 = 'b'.repeat(64), repairOrdinal = 0) => ({
  attemptGroupId: 'attempt-group-1',
  repairOrdinal,
  parentPayloadSha256: repairOrdinal === 0 ? null : 'c'.repeat(64),
  payloadSha256
});

const receiptFailure = (item, {
  payloadSha256 = 'b'.repeat(64),
  path = 'r[6].t',
  subjectKey = 'new_s3_mentioned_org_1',
  repairable = true
} = {}) => {
  const error = new Error(`${path} 引用了未声明主体 ${subjectKey}`);
  error.code = 'INVALID_AGENT_RESULT';
  error.receiptError = {
    stage: 'observation',
    itemId: item.itemId,
    inputSha256: item.inputSha256,
    payloadSha256,
    reasonCode: 'UNKNOWN_SUBJECT_REFERENCE',
    path,
    message: `${path} 引用了未声明主体 ${subjectKey}`,
    subjectKey,
    repairable
  };
  return error;
};

test('narrative call failure persists an unknown grade and still reaches normal production publication', async () => {
  const item = { ...descriptor('NARRATIVE-one', 'narrative'), fallbackReceipt: {
    assessments: [{ formId: 'FORM-1', status: 'failed', level: null, reason: '', tags: [], focus: '', evidenceIds: [] }],
    links: [], requestedSceneIds: [],
  } };
  let saved; let published = false;
  const result = await runAssetExtractionAction({
    projectRoot: 'C:/project', softwareSkills: { skillsRoot: 'C:/skills', episodeAssetSkillPath: 'C:/skills/episode/SKILL.md', episodeAssetReferencePaths: [] },
    concurrency: 1, codex: {}, signal: null, resetIdleTimer() {}, emitProgress() {}, verifySkills: async () => {},
    runThread: async () => { throw new Error('model connection failed'); },
    runAssetEngine: async ({ command, stage, payload }) => {
      if (command === 'inputs' || command === 'advance') return { ok: true, stage, items: stage === 'narrative' ? [item] : [] };
      if (command === 'commit') { saved = payload.receipt; return { ok: true }; }
      if (command === 'publish') {
        published = true;
        return { ok: true, runId: 'run', episodes: 1, assets: { characters: 0, creatures: 0, extras: 0, scenes: 0, props: 1 }, pending: 0 };
      }
      return { ok: true, stage };
    },
  });
  assert.equal(result.completed, true);
  assert.equal(published, true);
  assert.equal(saved.assessments[0].status, 'failed');
  assert.equal(saved.assessments[0].level, null);
  assert.match(saved.assessments[0].reason, /model connection failed/);
});

test('new extraction action runs all stages and serializes local commits', async () => {
  const observation = [descriptor('EP001-P001'), descriptor('EP002-P001')];
  const production = [descriptor('PRODUCTION-001', 'production')];
  const committed = [];
  const materialized = [];
  let activeInputs = 0;
  let activeCommits = 0;
  let maximumActiveCommits = 0;
  const referencesByPrompt = [];
  const listByStage = { observation, exclusion: [], identity: [], visual: [], narrative: [], narrative_context: [], production, series: [] };
  const runAssetEngine = async ({
    command, stage, itemId, payload, skillsRoot, assetEngineVersion
  }) => {
    assert.equal(skillsRoot, 'C:/skills');
    assert.equal(assetEngineVersion, 'v3');
    if (command === 'inputs') return { ok: true, stage, items: listByStage[stage] };
    if (command === 'commit') {
      assert.equal(activeInputs, 0, 'DuckDB commits must start after all inputs are compiled');
      activeCommits += 1;
      maximumActiveCommits = Math.max(maximumActiveCommits, activeCommits);
      await new Promise((resolve) => setTimeout(resolve, 5));
      committed.push({ stage, itemId, payload });
      activeCommits -= 1;
      return { ok: true };
    }
    if (command === 'advance') {
      return { ok: true, stage, items: listByStage[stage] };
    }
    if (command === 'barrier') return { ok: true, stage };
    if (command === 'materialize') {
      materialized.push(stage);
      return { ok: true };
    }
    if (command === 'publish') {
      return {
        ok: true,
        runId: 'AERUN-test',
        episodes: 2,
        assets: { characters: 1, creatures: 0, extras: 0, scenes: 1, props: 1 },
        pending: 0
      };
    }
    if (command === 'shutdown') return { ok: true, shutdown: true };
    throw new Error(`unexpected command ${command}`);
  };
  const result = await runAssetExtractionAction({
    projectRoot: 'C:/project',
    softwareSkills: {
      skillsRoot: 'C:/skills',
      episodeAssetSkillPath: 'C:/skills/episode/SKILL.md',
      episodeAssetReferencePaths: ['C:/skills/episode/references/all.md'],
      episodeAssetObservationReferencePaths: ['C:/skills/episode/references/observation.md'],
      episodeAssetProductionReferencePaths: ['C:/skills/episode/references/production.md']
    },
    concurrency: 3,
    codex: {},
    runThread: async ({
      prompt, strictSkillReferencePaths, outputSchema, sdkOutputSchema,
      cacheFirstPrompt, onRetry, onUsage, onInput
    }) => {
      referencesByPrompt.push({
        prompt, strictSkillReferencePaths, outputSchema, sdkOutputSchema, cacheFirstPrompt
      });
      if (prompt.endsWith('EP001-P001')) {
        onInput?.({ dynamicPromptUtf8Bytes: 128, effectivePromptUtf8Bytes: 512 });
        onRetry?.({ reason: 'CODEX_STREAM_ERROR' });
        onUsage?.({
          input_tokens: 100,
          cached_input_tokens: 64,
          cache_write_input_tokens: null,
          output_tokens: 20,
          reasoning_output_tokens: 5
        });
      }
      return JSON.stringify({ acceptedPrompt: prompt });
    },
    runAssetEngine,
    resetIdleTimer() {},
    emitProgress() {},
    verifySkills: async () => {},
    signal: null,
    cacheFirstPrompt: true
  });
  assert.equal(result.completed, true);
  assert.equal(result.processedCount, 2);
  assert.equal(maximumActiveCommits, 1);
  assert.deepEqual(materialized, ['identity', 'visual', 'narrative', 'production', 'series']);
  assert.deepEqual(committed.map(({ stage, itemId }) => `${stage}:${itemId}`).sort(), [
    'observation:EP001-P001',
    'observation:EP002-P001'
  ]);
  assert.deepEqual(
    referencesByPrompt.filter(({ prompt }) => prompt.startsWith('observation:'))
      .map(({ strictSkillReferencePaths }) => strictSkillReferencePaths),
    [
      ['C:/skills/episode/references/observation.md'],
      ['C:/skills/episode/references/observation.md']
    ]
  );
  assert.deepEqual(
    referencesByPrompt.map(({ outputSchema, sdkOutputSchema }) => ({ outputSchema, sdkOutputSchema })),
    Array.from({ length: 2 }, () => ({
      outputSchema: { type: 'object' }, sdkOutputSchema: { type: 'object' }
    }))
  );
  assert.ok(referencesByPrompt.every(({ cacheFirstPrompt }) => cacheFirstPrompt === true));
  const firstTiming = committed.find(({ itemId }) => itemId === 'EP001-P001').payload.timing;
  assert.equal(firstTiming.cacheFirstPrompt, true);
  assert.deepEqual(firstTiming.promptBytes, {
    dynamicTotal: 128, effectiveTotal: 512, maxEffective: 512, attemptCount: 1
  });
  assert.equal(firstTiming.inputTokens, 100);
  assert.equal(firstTiming.cachedInputTokens, 64);
  assert.equal(firstTiming.cacheWriteInputTokens, null);
  assert.equal(firstTiming.outputTokens, 20);
  assert.equal(firstTiming.reasoningOutputTokens, 5);
  assert.equal(firstTiming.usage.cache_write_input_tokens, null);
  assert.equal(firstTiming.retryCount, 1);
  assert.deepEqual(firstTiming.retryReasons, ['CODEX_STREAM_ERROR']);
  const missingTiming = committed.find(({ itemId }) => itemId === 'EP002-P001').payload.timing;
  assert.equal(missingTiming.inputTokens, null);
  assert.equal(missingTiming.cachedInputTokens, null);
  assert.equal(missingTiming.cacheWriteInputTokens, null);
  assert.equal(missingTiming.outputTokens, null);
  assert.equal(missingTiming.reasoningOutputTokens, null);
  assert.equal(missingTiming.retryCount, 0);
});

test('new extraction action does not repair an unstructured commit failure', async () => {
  const observation = [descriptor('EP001-P001')];
  let calls = 0;
  let commits = 0;
  let observedCacheFirstPrompt = null;
  const progress = [];
  const runAssetEngine = async ({ command, stage, itemId }) => {
    if (command === 'inputs') return { ok: true, stage, items: observation };
    if (command === 'commit') {
      commits += 1;
      const error = new Error('semantic validation failed');
      error.code = 'INVALID_AGENT_RESULT';
      throw error;
    }
    throw new Error(`unexpected ${command}`);
  };
  await assert.rejects(() => runAssetExtractionAction({
    projectRoot: 'C:/project',
    softwareSkills: {
      skillsRoot: 'C:/skills',
      episodeAssetSkillPath: 'C:/skills/episode/SKILL.md',
      episodeAssetReferencePaths: []
    },
    concurrency: 1,
    codex: {},
    runThread: async ({ cacheFirstPrompt }) => {
      calls += 1;
      observedCacheFirstPrompt = cacheFirstPrompt;
      return '{}';
    },
    runAssetEngine,
    resetIdleTimer() {},
    emitProgress(message) { progress.push(message); },
    verifySkills: async () => {},
    signal: null
  }), /semantic validation failed/u);
  assert.equal(calls, 1);
  assert.equal(commits, 1);
  assert.equal(observedCacheFirstPrompt, false);
  assert.equal(progress.some((message) => message.includes('修复重试')), false);
});

test('new extraction action repairs a precisely attributed invalid receipt once', async () => {
  const item = descriptor('EP054-P001');
  const observation = [item];
  const commits = [];
  const progress = [];
  let agentCalls = 0;
  const runAssetEngine = async ({ command, stage, itemId, payload }) => {
    if (command === 'inputs') {
      return { ok: true, stage, items: stage === 'observation' ? observation : [] };
    }
    if (command === 'commit') {
      commits.push({ itemId, payload });
      if (commits.length === 1) throw receiptFailure(item);
      return { ok: true };
    }
    if (command === 'advance' || command === 'barrier' || command === 'materialize') {
      return { ok: true, stage, items: [] };
    }
    if (command === 'publish') {
      return {
        ok: true,
        runId: 'AERUN-test',
        episodes: 1,
        assets: { characters: 0, creatures: 0, extras: 0, scenes: 0, props: 0 },
        pending: 0
      };
    }
    if (command === 'shutdown') return { ok: true, shutdown: true };
    throw new Error(`unexpected ${command}`);
  };
  const result = await runAssetExtractionAction({
    projectRoot: 'C:/project',
    softwareSkills: {
      skillsRoot: 'C:/skills',
      episodeAssetSkillPath: 'C:/skills/episode/SKILL.md',
      episodeAssetReferencePaths: []
    },
    concurrency: 1,
    codex: {},
    runThread: async ({ prompt }) => {
      agentCalls += 1;
      if (agentCalls === 2) {
        assert.match(prompt, /EP054-P001|observation:EP054-P001/u);
        assert.match(prompt, /r\[6\]\.t/u);
        assert.match(prompt, /r\[6\]\.t 引用了未声明主体 new_s3_mentioned_org_1/u);
        assert.match(prompt, /完整替代 Wire/u);
      }
      return JSON.stringify({ attempt: agentCalls });
    },
    runAssetEngine,
    resetIdleTimer() {},
    emitProgress(message) { progress.push(message); },
    verifySkills: async () => {},
    signal: null
  });

  assert.equal(result.processedCount, 1);
  assert.equal(agentCalls, 2);
  assert.deepEqual(commits.map(({ payload }) => payload.attempt.repairOrdinal), [0, 1]);
  assert.equal(commits[1].payload.attempt.parentPayloadSha256, 'b'.repeat(64));
  assert.deepEqual(commits[1].payload.timing.retryReasons, [
    'INVALID_AGENT_RECEIPT:UNKNOWN_SUBJECT_REFERENCE'
  ]);
  assert.ok(progress.some((message) => (
    message.includes('正在修复 Observation EP054-P001（1/2）')
    && message.includes('r[6].t')
  )));
});

test('new extraction action stops after two invalid targeted repairs', async () => {
  const item = descriptor('EP054-P001');
  let agentCalls = 0;
  let commits = 0;
  await assert.rejects(() => runAssetExtractionAction({
    projectRoot: 'C:/project',
    softwareSkills: {
      skillsRoot: 'C:/skills',
      episodeAssetSkillPath: 'C:/skills/episode/SKILL.md',
      episodeAssetReferencePaths: []
    },
    concurrency: 1,
    codex: {},
    runThread: async () => {
      agentCalls += 1;
      return JSON.stringify({ attempt: agentCalls });
    },
    runAssetEngine: async ({ command, stage }) => {
      if (command === 'inputs') return { ok: true, stage, items: [item] };
      if (command === 'commit') {
        commits += 1;
        throw receiptFailure(item, { payloadSha256: String(commits).repeat(64) });
      }
      if (command === 'shutdown') return { ok: true, shutdown: true };
      throw new Error(`unexpected ${command}`);
    },
    resetIdleTimer() {},
    emitProgress() {},
    verifySkills: async () => {},
    signal: null
  }), (error) => (
    error?.code === 'INVALID_AGENT_RESULT'
    && /Observation EP054-P001/u.test(error.message)
    && /r\[6\]\.t/u.test(error.message)
    && /已自动修复 2 次/u.test(error.message)
  ));
  assert.equal(agentCalls, 3);
  assert.equal(commits, 3);
});

test('new extraction action never restarts an exhausted durable receipt', async () => {
  const item = descriptor('EP022-P001');
  const repairCandidate = {
    inputSha256: item.inputSha256,
    receipt: { invalid: true },
    timing: { agentSeconds: 7, retryReasons: [] },
    attempt: attempt('b'.repeat(64), 2),
    error: {
      reasonCode: 'SEMANTIC_VALIDATION_FAILED',
      path: '$',
      message: 'entityGroups do not partition members; missing=[\'EP022-P001:seed_s1_object_1\']'
    }
  };
  let agentCalls = 0;
  await assert.rejects(() => runAssetExtractionAction({
    projectRoot: 'C:/project',
    softwareSkills: {
      skillsRoot: 'C:/skills',
      episodeAssetSkillPath: 'C:/skills/episode/SKILL.md',
      episodeAssetReferencePaths: []
    },
    concurrency: 1,
    codex: {},
    runThread: async () => {
      agentCalls += 1;
      throw new Error('exhausted receipt must not start a new Agent session');
    },
    runAssetEngine: async ({ command, stage }) => {
      if (command === 'inputs') {
        return { ok: true, stage, items: stage === 'observation'
          ? [{ ...item, repairCandidate }]
          : [] };
      }
      if (command === 'shutdown') return { ok: true, shutdown: true };
      throw new Error(`unexpected ${command}`);
    },
    resetIdleTimer() {},
    emitProgress() {},
    verifySkills: async () => {},
    signal: null
  }), (error) => (
    error?.code === 'INVALID_AGENT_RESULT'
    && /EP022-P001:seed_s1_object_1/u.test(error.message)
    && /已自动修复 2 次/u.test(error.message)
  ));
  assert.equal(agentCalls, 0);
});

test('new extraction action replays one exact durable receipt before any Agent call', async () => {
  const cachedReceipt = {
    inputSha256: 'a'.repeat(64),
    receipt: { k: 'observation_delta_v3', v: 3 },
    timing: { agentSeconds: 42, retryCount: 0 },
    attempt: attempt()
  };
  const observation = [{ ...descriptor('EP004-P001'), cachedReceipt }];
  const commits = [];
  let calls = 0;
  const progress = [];
  const runAssetEngine = async ({ command, stage, itemId, payload }) => {
    if (command === 'inputs') {
      return { ok: true, stage, items: stage === 'observation' ? observation : [] };
    }
    if (command === 'commit') {
      commits.push({ stage, itemId, payload });
      return { ok: true };
    }
    if (command === 'advance' || command === 'barrier' || command === 'materialize') {
      return { ok: true, stage, items: [] };
    }
    if (command === 'publish') {
      return {
        ok: true,
        runId: 'AERUN-test',
        episodes: 1,
        assets: { characters: 0, creatures: 0, extras: 0, scenes: 0, props: 0 },
        pending: 0
      };
    }
    if (command === 'shutdown') return { ok: true, shutdown: true };
    throw new Error(`unexpected ${command}`);
  };
  const result = await runAssetExtractionAction({
    projectRoot: 'C:/project',
    softwareSkills: {
      skillsRoot: 'C:/skills',
      episodeAssetSkillPath: 'C:/skills/episode/SKILL.md',
      episodeAssetReferencePaths: []
    },
    concurrency: 1,
    codex: {},
    runThread: async () => {
      calls += 1;
      throw new Error('Agent must not be called for an exact durable receipt');
    },
    runAssetEngine,
    resetIdleTimer() {},
    emitProgress(message) { progress.push(message); },
    verifySkills: async () => {},
    signal: null
  });
  assert.equal(result.processedCount, 0);
  assert.equal(calls, 0);
  assert.deepEqual(commits, [{
    stage: 'observation',
    itemId: 'EP004-P001',
    payload: {
      inputSha256: cachedReceipt.inputSha256,
      receipt: cachedReceipt.receipt,
      timing: cachedReceipt.timing,
      attempt: {
        attemptGroupId: cachedReceipt.attempt.attemptGroupId,
        repairOrdinal: 0,
        parentPayloadSha256: null
      }
    }
  }]);
  assert.ok(progress.some((message) => message.includes('未调用 Agent')));
});

test('new extraction action resumes a rejected durable receipt at the next repair ordinal', async () => {
  const item = descriptor('EP054-P001');
  const repairCandidate = {
    inputSha256: item.inputSha256,
    receipt: { invalid: true },
    timing: {
      startedAt: '2026-08-21T00:00:00.000Z',
      agentSeconds: 7,
      retryReasons: [],
      usage: Object.fromEntries([
        'input_tokens', 'cached_input_tokens', 'cache_write_input_tokens',
        'output_tokens', 'reasoning_output_tokens'
      ].map((key) => [key, null]))
    },
    attempt: attempt('b'.repeat(64), 0),
    error: {
      reasonCode: 'UNKNOWN_SUBJECT_REFERENCE',
      path: 'r[6].t',
      message: 'r[6].t 引用了未声明主体 new_s3_mentioned_org_1'
    }
  };
  const observation = [{ ...item, repairCandidate }];
  const commits = [];
  let agentCalls = 0;
  const runAssetEngine = async ({ command, stage, itemId, payload }) => {
    if (command === 'inputs') {
      return { ok: true, stage, items: stage === 'observation' ? observation : [] };
    }
    if (command === 'commit') {
      commits.push({ itemId, payload });
      return { ok: true };
    }
    if (command === 'advance' || command === 'barrier' || command === 'materialize') {
      return { ok: true, stage, items: [] };
    }
    if (command === 'publish') {
      return {
        ok: true,
        runId: 'AERUN-test',
        episodes: 1,
        assets: { characters: 0, creatures: 0, extras: 0, scenes: 0, props: 0 },
        pending: 0
      };
    }
    if (command === 'shutdown') return { ok: true, shutdown: true };
    throw new Error(`unexpected ${command}`);
  };
  const result = await runAssetExtractionAction({
    projectRoot: 'C:/project',
    softwareSkills: {
      skillsRoot: 'C:/skills',
      episodeAssetSkillPath: 'C:/skills/episode/SKILL.md',
      episodeAssetReferencePaths: []
    },
    concurrency: 1,
    codex: {},
    runThread: async ({ prompt }) => {
      agentCalls += 1;
      assert.match(prompt, /上一份无效 Wire/u);
      assert.match(prompt, /r\[6\]\.t 引用了未声明主体 new_s3_mentioned_org_1/u);
      return '{"fixed":true}';
    },
    runAssetEngine,
    resetIdleTimer() {},
    emitProgress() {},
    verifySkills: async () => {},
    signal: null
  });
  assert.equal(result.processedCount, 1);
  assert.equal(agentCalls, 1);
  assert.equal(commits.length, 1);
  assert.equal(commits[0].payload.attempt.repairOrdinal, 1);
  assert.equal(commits[0].payload.attempt.parentPayloadSha256, 'b'.repeat(64));
  assert.equal(commits[0].payload.timing.agentSeconds >= 7, true);
  assert.deepEqual(commits[0].payload.timing.retryReasons, [
    'INVALID_AGENT_RECEIPT:UNKNOWN_SUBJECT_REFERENCE'
  ]);
});

test('new extraction action aborts a hung item at the per-item deadline and keeps it pending', async () => {
  const observation = [descriptor('EP006-P001')];
  let commits = 0;
  const progress = [];
  const runAssetEngine = async ({ command, stage }) => {
    if (command === 'inputs') return { ok: true, stage, items: observation };
    if (command === 'commit') {
      commits += 1;
      return { ok: true };
    }
    throw new Error(`unexpected ${command}`);
  };

  await assert.rejects(() => runAssetExtractionAction({
    projectRoot: 'C:/project',
    softwareSkills: {
      skillsRoot: 'C:/skills',
      episodeAssetSkillPath: 'C:/skills/episode/SKILL.md',
      episodeAssetReferencePaths: []
    },
    concurrency: 1,
    codex: {},
    runThread: async ({ signal: itemSignal }) => new Promise((resolve, reject) => {
      itemSignal.addEventListener('abort', () => reject(itemSignal.reason), { once: true });
    }),
    runAssetEngine,
    resetIdleTimer() {},
    emitProgress(message) { progress.push(message); },
    verifySkills: async () => {},
    signal: null,
    agentItemTimeoutMs: 20
  }), (error) => error?.code === 'CODEX_AGENT_TIMEOUT');

  assert.equal(commits, 0);
  assert.ok(progress.some((message) => (
    message.includes('EP006-P001') && message.includes('已中止；已提交进度保留')
  )));
});

test('new extraction action attributes Codex input rejection to the exact stage item', async () => {
  const identity = [descriptor('RC-0013', 'identity')];
  const runAssetEngine = async ({ command, stage }) => {
    if (command === 'inputs') {
      return { ok: true, stage, items: stage === 'identity' ? identity : [] };
    }
    if (command === 'advance') return { ok: true, stage, items: [] };
    if (command === 'barrier' || command === 'materialize') return { ok: true, stage };
    if (command === 'shutdown') return { ok: true, shutdown: true };
    throw new Error(`unexpected ${command}`);
  };

  await assert.rejects(() => runAssetExtractionAction({
    projectRoot: 'C:/project',
    softwareSkills: {
      skillsRoot: 'C:/skills',
      episodeAssetSkillPath: 'C:/skills/episode/SKILL.md',
      episodeAssetReferencePaths: []
    },
    concurrency: 1,
    codex: {},
    runThread: async () => {
      const error = new Error('turn/start failed: Input exceeds the maximum length');
      error.code = 'CODEX_AGENT_FAILED';
      throw error;
    },
    runAssetEngine,
    resetIdleTimer() {},
    emitProgress() {},
    verifySkills: async () => {},
    signal: null
  }), (error) => (
    error?.code === 'CODEX_INPUT_CAPACITY_EXCEEDED'
    && error.message.includes('跨集身份 pair 定向裁决 RC-0013')
    && error.message.includes('技术容量错误不会转成人工审核')
  ));
});

test('v4-shadow action sends a shadow publish payload, records Wire V3, and shuts down', async () => {
  const calls = [];
  let publishCall = null;
  const runAssetEngine = async ({
    command, stage, payload, assetEngineVersion
  }) => {
    calls.push(`${command}:${stage ?? ''}`);
    assert.equal(assetEngineVersion, 'v4-shadow');
    let result;
    if (command === 'inputs') result = { ok: true, stage, items: [] };
    else if (command === 'advance') result = { ok: true, stage, items: [] };
    else if (command === 'barrier' || command === 'materialize') result = { ok: true, stage };
    else if (command === 'publish') {
      publishCall = { payload, assetEngineVersion };
      result = {
        ok: true,
        runId: 'AERUN-resident',
        episodes: 0,
        assets: { characters: 0, creatures: 0, extras: 0, scenes: 0, props: 0 },
        pending: 0
      };
    } else if (command === 'shutdown') result = { ok: true, shutdown: true };
    else throw new Error(`unexpected ${command}`);
    return result;
  };

  const result = await runAssetExtractionAction({
    projectRoot: 'C:/project',
    softwareSkills: {
      skillsRoot: 'C:/skills',
      episodeAssetSkillPath: 'C:/skills/episode/SKILL.md',
      episodeAssetReferencePaths: []
    },
    concurrency: 1,
    codex: {},
    runThread: async () => { throw new Error('no Agent item expected'); },
    runAssetEngine,
    resetIdleTimer() {},
    emitProgress() {},
    verifySkills: async () => {},
    signal: null,
    assetEngineVersion: 'v4-shadow'
  });

  assert.equal(result.completed, true);
  assert.equal(result.shadow, true);
  assert.equal(result.assetEngineVersion, 'v4-shadow');
  assert.equal(result.observationInputViewVersion, 6);
  assert.equal(result.observationWireVersion, 3);
  assert.equal(result.clauseEvidenceVersion, 2);
  assert.equal(result.semanticSchemaVersion, 1);
  assert.equal(result.semanticResolverVersion, 1);
  assert.match(result.summary, /未正式发布/u);
  assert.deepEqual(publishCall, {
    payload: { mode: 'shadow' },
    assetEngineVersion: 'v4-shadow'
  });
  assert.deepEqual(calls.filter((value) => value.startsWith('barrier:')), [
    'barrier:observation',
    'barrier:exclusion',
    'barrier:identity',
    'barrier:visual',
    'barrier:narrative',
    'barrier:narrative_context',
    'barrier:production',
    'barrier:series'
  ]);
  assert.equal(calls.at(-1), 'shutdown:');
});
