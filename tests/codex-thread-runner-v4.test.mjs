import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { withClosedNativeSkillTaskBoundary } from '../src/server/codex-agent/native-skill-task-boundary.mjs';
import {
  createCodexThreadRunner,
  normalizeCodexTurnUsage
} from '../src/server/codex-agent/thread-runner.mjs';

const resources = [
  { name: 'references/z-last.md', content: 'z rules', ignoredMetadata: 'not prompt material' },
  { name: 'SKILL.md', content: 'skill rules' },
  { name: 'references/a-first.md', content: 'a rules' }
];

test('cache-first native Skill envelope keeps legacy order off and builds a stable prefix on', () => {
  const legacy = withClosedNativeSkillTaskBoundary('dynamic $demo-skill task', {
    skillId: 'demo-skill', resources
  });
  assert.ok(legacy.indexOf('dynamic 当前任务已装填的原生 Skill task')
    < legacy.indexOf('<native-skill-resources-json>'));

  const cacheFirst = withClosedNativeSkillTaskBoundary('dynamic $demo-skill task', {
    skillId: 'demo-skill', resources, cacheFirstPrompt: true
  });
  const resourcesStart = cacheFirst.indexOf('<native-skill-resources-json>');
  const taskStart = cacheFirst.indexOf('<task-input>');
  assert.ok(resourcesStart > 0 && resourcesStart < taskStart);
  assert.match(cacheFirst.slice(0, taskStart), /稳定前缀/u);
  assert.doesNotMatch(cacheFirst, /\$demo-skill/u);
  assert.match(cacheFirst.slice(taskStart), /dynamic 当前任务已装填的原生 Skill task/u);

  const resourceDocument = JSON.parse(cacheFirst.match(
    /<native-skill-resources-json>\n([^\n]+)\n<\/native-skill-resources-json>/u
  )[1]);
  assert.deepEqual(resourceDocument, [
    { name: 'SKILL.md', content: 'skill rules' },
    { name: 'references/a-first.md', content: 'a rules' },
    { name: 'references/z-last.md', content: 'z rules' }
  ]);

  const firstPacket = withClosedNativeSkillTaskBoundary(
    'fixed Observation contract\n输入：\n{"packet":1}',
    { skillId: 'demo-skill', resources, cacheFirstPrompt: true }
  );
  const secondPacket = withClosedNativeSkillTaskBoundary(
    'fixed Observation contract\n输入：\n{"packet":2}',
    { skillId: 'demo-skill', resources, cacheFirstPrompt: true }
  );
  const stablePrefix = (value) => value.slice(0, value.indexOf('<task-input>'));
  assert.equal(stablePrefix(firstPacket), stablePrefix(secondPacket));
  assert.match(stablePrefix(firstPacket), /fixed Observation contract/u);
  assert.doesNotMatch(stablePrefix(firstPacket), /"packet":1/u);
  assert.match(firstPacket.slice(firstPacket.indexOf('<task-input>')), /"packet":1/u);
});

test('Codex usage normalization preserves measured zeroes and represents missing fields as null', () => {
  assert.deepEqual(normalizeCodexTurnUsage({
    input_tokens: 100,
    cached_input_tokens: 64,
    cache_write_input_tokens: 32,
    output_tokens: 20,
    reasoning_output_tokens: 7
  }), {
    input_tokens: 100,
    cached_input_tokens: 64,
    cache_write_input_tokens: 32,
    output_tokens: 20,
    reasoning_output_tokens: 7
  });
  assert.deepEqual(normalizeCodexTurnUsage({
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0
  }), {
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0
  });
  assert.deepEqual(normalizeCodexTurnUsage({}), {
    input_tokens: null,
    cached_input_tokens: null,
    cache_write_input_tokens: null,
    output_tokens: null,
    reasoning_output_tokens: null
  });
  assert.deepEqual(normalizeCodexTurnUsage({
    prompt_tokens: 50,
    prompt_tokens_details: { cached_tokens: 24, cache_write_tokens: 8 },
    completion_tokens: 12,
    completion_tokens_details: { reasoning_tokens: 3 }
  }), {
    input_tokens: 50,
    cached_input_tokens: 24,
    cache_write_input_tokens: 8,
    output_tokens: 12,
    reasoning_output_tokens: 3
  });
});

test('thread runner exposes normalized usage without changing string results or reusing threads', async () => {
  const workingDirectory = path.resolve('skills');
  const skillRoot = path.join(
    workingDirectory, '.agents', 'skills', 'ka-episode-asset-analysis'
  );
  const skillPath = path.join(skillRoot, 'SKILL.md');
  const referencePaths = [
    path.join(skillRoot, 'references', 'observation-mode.md'),
    path.join(skillRoot, 'references', 'compiler-observation-contract.md')
  ];
  const usages = [];
  const retries = [];
  const prompts = [];
  let threadCount = 0;
  const usageDocuments = [
    {
      input_tokens: 100,
      cached_input_tokens: 80,
      cache_write_input_tokens: 10,
      output_tokens: 20,
      reasoning_output_tokens: 5
    },
    { input_tokens: 90, output_tokens: 18 }
  ];
  const codex = {
    startThread() {
      const index = threadCount;
      threadCount += 1;
      return {
        async runStreamed(prompt) {
          prompts.push(prompt);
          return {
            events: (async function* () {
              if (index === 0) yield { type: 'error', message: 'temporary connection reset' };
              yield {
                type: 'item.completed',
                item: { type: 'agent_message', text: `result-${index + 1}` }
              };
              yield { type: 'turn.completed', usage: usageDocuments[index] };
            })()
          };
        }
      };
    }
  };
  const runThread = createCodexThreadRunner({
    projectRoot: workingDirectory,
    runtimeConfig: { model: null, reasoningEffort: null },
    signal: new AbortController().signal,
    retryLimit: 2,
    abort: () => {},
    getAbortError: () => null,
    resetIdleTimer: () => {},
    emitProgress: () => {},
    cacheFirstPrompt: true,
    onRetry: async (retry) => { retries.push(retry); },
    onUsage: async (usage) => { usages.push(usage); }
  });
  const common = {
    codex,
    outputSchema: { type: 'object' },
    sdkOutputSchema: { type: 'object' },
    sandboxMode: 'read-only',
    strictAssetEngine: true,
    workingDirectory,
    strictSkillReadPath: skillPath,
    strictSkillReferencePaths: referencePaths
  };

  assert.equal(await runThread({
    ...common, prompt: 'fixed contract\n输入：\n{"packet":1}'
  }), 'result-1');
  assert.equal(await runThread({
    ...common, prompt: 'fixed contract\n输入：\n{"packet":2}'
  }), 'result-2');
  assert.equal(threadCount, 2);
  assert.equal(prompts.length, 2);
  assert.equal(
    prompts[0].slice(0, prompts[0].indexOf('<task-input>')),
    prompts[1].slice(0, prompts[1].indexOf('<task-input>'))
  );
  assert.ok(prompts[0].indexOf('<native-skill-resources-json>')
    < prompts[0].indexOf('<task-input>'));
  assert.deepEqual(retries, [{
    scope: 'stream', attempt: 1, reason: 'CODEX_STREAM_ERROR'
  }]);
  assert.deepEqual(usages, [
    usageDocuments[0],
    {
      input_tokens: 90,
      cached_input_tokens: null,
      cache_write_input_tokens: null,
      output_tokens: 18,
      reasoning_output_tokens: null
    }
  ]);
});
