import assert from 'node:assert/strict';
import test from 'node:test';

import { runAssetExtractionAction } from '../src/server/codex-agent/asset-extraction-action.mjs';


const descriptor = (itemId, stage = 'observation') => ({
  itemId,
  inputSha256: 'a'.repeat(64),
  status: 'PENDING',
  prompt: `${stage}:${itemId}`,
  outputSchema: { type: 'object' }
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
  const listByStage = { observation, exclusion: [], identity: [], visual: [], production };
  const runAssetEngine = async ({ command, stage, itemId, payload, skillsRoot }) => {
    assert.equal(skillsRoot, 'C:/skills');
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
    throw new Error(`unexpected command ${command}`);
  };
  const result = await runAssetExtractionAction({
    projectRoot: 'C:/project',
    softwareSkills: {
      skillsRoot: 'C:/skills',
      episodeAssetSkillPath: 'C:/skills/episode/SKILL.md',
      episodeAssetReferencePaths: ['C:/skills/episode/references/all.md'],
      episodeAssetObservationReferencePaths: ['C:/skills/episode/references/observation.md']
    },
    concurrency: 3,
    codex: {},
    runThread: async ({ prompt, strictSkillReferencePaths }) => {
      referencesByPrompt.push({ prompt, strictSkillReferencePaths });
      return JSON.stringify({ acceptedPrompt: prompt });
    },
    runAssetEngine,
    resetIdleTimer() {},
    emitProgress() {},
    verifySkills: async () => {},
    signal: null
  });
  assert.equal(result.completed, true);
  assert.equal(result.processedCount, 3);
  assert.equal(maximumActiveCommits, 1);
  assert.deepEqual(materialized, ['identity', 'visual', 'production']);
  assert.deepEqual(committed.map(({ stage, itemId }) => `${stage}:${itemId}`).sort(), [
    'observation:EP001-P001',
    'observation:EP002-P001',
    'production:PRODUCTION-001'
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
    referencesByPrompt.find(({ prompt }) => prompt.startsWith('production:'))
      .strictSkillReferencePaths,
    ['C:/skills/episode/references/all.md']
  );
});

test('new extraction action performs only one schema repair retry', async () => {
  const observation = [descriptor('EP001-P001')];
  let calls = 0;
  let commits = 0;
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
    runThread: async () => {
      calls += 1;
      return '{}';
    },
    runAssetEngine,
    resetIdleTimer() {},
    emitProgress() {},
    verifySkills: async () => {},
    signal: null
  }), /semantic validation failed/u);
  assert.equal(calls, 2);
  assert.equal(commits, 2);
});
