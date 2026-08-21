import assert from 'node:assert/strict';
import test from 'node:test';

import { runAdaptivePool } from '../src/server/codex-agent/adaptive-concurrency.mjs';


test('adaptive pool respects the configured maximum and preserves input order', async () => {
  let active = 0;
  let maximum = 0;
  const result = await runAdaptivePool([1, 2, 3, 4, 5, 6], async (value) => {
    active += 1;
    maximum = Math.max(maximum, active);
    await new Promise((resolve) => setTimeout(resolve, value % 2 ? 4 : 1));
    active -= 1;
    return value * 2;
  }, { maxConcurrency: 3, baseBackoffMs: 0 });
  assert.deepEqual(result, [2, 4, 6, 8, 10, 12]);
  assert.equal(maximum, 3);
});

test('adaptive pool can carry a reduced starting limit into the next phase', async () => {
  let active = 0;
  let maximum = 0;
  await runAdaptivePool([1, 2, 3, 4, 5, 6], async () => {
    active += 1;
    maximum = Math.max(maximum, active);
    await new Promise((resolve) => setTimeout(resolve, 2));
    active -= 1;
  }, {
    maxConcurrency: 6,
    initialConcurrency: 2,
    recoverySuccesses: 100,
    baseBackoffMs: 0
  });
  assert.equal(maximum, 2);
});

test('adaptive pool halves concurrency on 429 and recovers after successful work', async () => {
  const attempts = new Map();
  const changes = [];
  const result = await runAdaptivePool([1, 2, 3, 4, 5], async (value) => {
    const attempt = (attempts.get(value) ?? 0) + 1;
    attempts.set(value, attempt);
    if (value === 1 && attempt === 1) {
      const error = new Error('429 rate limit exceeded');
      error.code = 'CODEX_RATE_LIMITED';
      throw error;
    }
    return value;
  }, {
    maxConcurrency: 4, recoverySuccesses: 2, baseBackoffMs: 0,
    onConcurrencyChange: (change) => changes.push(change),
  });
  assert.deepEqual(result, [1, 2, 3, 4, 5]);
  assert.equal(attempts.get(1), 2);
  assert.deepEqual(changes.slice(0, 2).map((item) => [item.concurrency, item.reason]), [
    [2, 'rate-limit'], [3, 'recovery'],
  ]);
  assert.equal(changes.every((item) => item.concurrency <= 4), true);
});

test('successes launched before a throttle cannot immediately restore concurrency', async () => {
  let releaseOldWork;
  const oldWorkGate = new Promise((resolve) => { releaseOldWork = resolve; });
  const attempts = new Map();
  const changes = [];
  const result = await runAdaptivePool([1, 2, 3, 4], async (value) => {
    const attempt = (attempts.get(value) ?? 0) + 1;
    attempts.set(value, attempt);
    if (value === 1 && attempt === 1) {
      const error = new Error('429 rate limit exceeded');
      error.code = 'CODEX_RATE_LIMITED';
      throw error;
    }
    if (value !== 1) await oldWorkGate;
    return value;
  }, {
    maxConcurrency: 4,
    recoverySuccesses: 2,
    baseBackoffMs: 0,
    onConcurrencyChange: (change) => changes.push(change),
    onRetry: () => releaseOldWork(),
  });
  assert.deepEqual(result, [1, 2, 3, 4]);
  assert.deepEqual(changes.map((item) => [item.concurrency, item.reason]), [
    [2, 'rate-limit'],
  ]);
});

test('adaptive pool fails after the bounded retry count', async () => {
  await assert.rejects(
    runAdaptivePool(['case'], async () => {
      const error = new Error('too many requests');
      error.code = 'CODEX_RATE_LIMITED';
      throw error;
    }, { maxConcurrency: 2, retryLimit: 2, baseBackoffMs: 0 }),
    (error) => error.code === 'CODEX_RATE_LIMITED'
  );
});

test('adaptive pool retries only the identified Codex model-refresh startup timeout', async () => {
  let attempts = 0;
  const retries = [];
  const changes = [];
  const result = await runAdaptivePool(['RC-0025'], async (value) => {
    attempts += 1;
    if (attempts === 1) {
      const cause = new Error(
        'codex_models_manager::manager: failed to refresh available models: timeout waiting for child process to exit'
      );
      const error = new Error('Codex Agent 执行失败', { cause });
      error.code = 'CODEX_AGENT_FAILED';
      throw error;
    }
    return value;
  }, {
    maxConcurrency: 6,
    baseBackoffMs: 0,
    onRetry: (event) => retries.push(event.reason),
    onConcurrencyChange: (event) => changes.push(event)
  });
  assert.deepEqual(result, ['RC-0025']);
  assert.equal(attempts, 2);
  assert.deepEqual(retries, ['runtime-startup']);
  assert.deepEqual(changes, [{ concurrency: 3, reason: 'runtime-startup' }]);
});

test('adaptive pool does not retry an unrelated Codex Agent failure', async () => {
  let attempts = 0;
  await assert.rejects(
    runAdaptivePool(['RC-0025'], async () => {
      attempts += 1;
      const error = new Error('Codex Agent returned an invalid receipt');
      error.code = 'CODEX_AGENT_FAILED';
      throw error;
    }, { maxConcurrency: 6, baseBackoffMs: 0 }),
    /invalid receipt/u
  );
  assert.equal(attempts, 1);
});

test('adaptive pool waits for already active work before surfacing a fatal error', async () => {
  const completed = [];
  await assert.rejects(
    runAdaptivePool([1, 2, 3], async (value) => {
      if (value === 1) throw new Error('fatal contract error');
      await new Promise((resolve) => setTimeout(resolve, 8));
      completed.push(value);
      return value;
    }, { maxConcurrency: 3, baseBackoffMs: 0 }),
    /fatal contract error/u
  );
  assert.deepEqual(completed.sort(), [2, 3]);
});

test('a concurrent rate-limit retry cannot outlive a fatal pool error', async () => {
  await assert.rejects(
    runAdaptivePool([1, 2], async (value) => {
      if (value === 1) {
        await new Promise((resolve) => setTimeout(resolve, 1));
        throw new Error('fatal contract error');
      }
      const error = new Error('429 rate limit exceeded');
      error.code = 'CODEX_RATE_LIMITED';
      throw error;
    }, { maxConcurrency: 2, baseBackoffMs: 5 }),
    /fatal contract error/u
  );
});
