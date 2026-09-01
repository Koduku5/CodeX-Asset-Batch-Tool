import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { screenplayPipelinePaths } from '../src/server/screenplay-pipeline/contracts.mjs';
import { recordMergeAttemptFailure } from '../src/server/screenplay-pipeline/merge-block-attempt-state.mjs';

test('merge retry state beyond block-999 persists across a fresh module reader', async (context) => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'ka-merge-attempt-'));
  context.after(() => rm(projectRoot, { recursive: true, force: true }));
  const attemptsRoot = screenplayPipelinePaths(projectRoot).coreferenceMergeBlocks;
  await mkdir(attemptsRoot, { recursive: true });
  const binding = {
    blockId: 'block-1000',
    operationId: 'merge-block-1000',
    inputFingerprint: 'a'.repeat(64),
    errorCode: 'MERGE_AGENT_FAILURE',
    errorMessage: 'Codex Agent 临时不可用\n请稍后重试'
  };

  const first = await recordMergeAttemptFailure(projectRoot, binding);

  assert.equal(first.attempts, 1);
  assert.equal(JSON.parse(await readFile(
    join(attemptsRoot, 'block-1000-attempts.json'),
    'utf8'
  )).blockId, binding.blockId);
  assert.equal(first.lastErrorMessage, 'Codex Agent 临时不可用 请稍后重试');
  const { readMergeAttemptState: readAfterRestart } = await import(
    `../src/server/screenplay-pipeline/merge-block-attempt-state.mjs?restart=${Date.now()}`
  );
  assert.deepEqual(await readAfterRestart(projectRoot, binding.blockId), first);
});
