import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createStageTimingSaveCoordinator,
  saveStageTimingsWithRetry,
} from '../src/ui/services/stage-timing-persistence.mjs';

test('stage timing persistence retries with bounded delays and preserves the payload', async () => {
  const calls = [];
  const delays = [];
  const adapter = {
    async saveStageTimings(input) {
      calls.push(input);
      if (calls.length < 3) throw new Error(`attempt ${calls.length}`);
      return { saved: true };
    },
  };
  const stages = { analysis: 42 };

  const result = await saveStageTimingsWithRetry(adapter, 'project-a', stages, async (delayMs) => {
    delays.push(delayMs);
  });

  assert.deepEqual(result, { saved: true });
  assert.deepEqual(delays, [250, 1000]);
  assert.deepEqual(calls, Array.from({ length: 3 }, () => ({ projectId: 'project-a', stages })));
});

test('stage timing persistence exposes the final adapter failure', async () => {
  const errors = [new Error('first'), new Error('second'), new Error('final')];
  let attempt = 0;
  const adapter = { saveStageTimings: async () => { throw errors[attempt++]; } };

  await assert.rejects(
    saveStageTimingsWithRetry(adapter, 'project-a', {}, async () => {}),
    errors[2],
  );
  assert.equal(attempt, 3);
});

test('stage timing save coordinator coalesces queued checkpoints to the latest snapshot', async () => {
  const calls = [];
  let releaseFirst;
  const firstSave = new Promise((resolve) => { releaseFirst = resolve; });
  const adapter = {
    async saveStageTimings({ stages }) {
      calls.push(stages);
      if (calls.length === 1) await firstSave;
    },
  };
  const coordinator = createStageTimingSaveCoordinator({ adapter, wait: async () => {} });

  const saving = coordinator.request('project-a', { analysis: 1 });
  await Promise.resolve();
  coordinator.request('project-a', { analysis: 2 });
  coordinator.request('project-a', { analysis: 3 });
  releaseFirst();
  await saving;
  await coordinator.flush('project-a');

  assert.deepEqual(calls, [{ analysis: 1 }, { analysis: 3 }]);
});

test('stage timing save coordinator does not rewrite a seeded persisted snapshot', async () => {
  let calls = 0;
  const coordinator = createStageTimingSaveCoordinator({
    adapter: { saveStageTimings: async () => { calls += 1; } },
  });
  coordinator.seed('project-a', { analysis: 8 });

  await coordinator.request('project-a', { analysis: 8 });
  assert.equal(calls, 0);
});

test('stage timing save coordinator deduplicates the active write and preserves a latest reversion', async () => {
  const calls = [];
  const releases = [];
  const adapter = {
    async saveStageTimings({ stages }) {
      calls.push(stages);
      await new Promise((resolve) => { releases.push(resolve); });
    },
  };
  const coordinator = createStageTimingSaveCoordinator({ adapter, wait: async () => {} });
  coordinator.seed('project-a', { analysis: 1 });

  const saving = coordinator.request('project-a', { analysis: 2 });
  await Promise.resolve();
  coordinator.request('project-a', { analysis: 2 });
  coordinator.request('project-a', { analysis: 1 });
  releases.shift()();
  await new Promise((resolve) => setImmediate(resolve));
  releases.shift()();
  await saving;

  assert.deepEqual(calls, [{ analysis: 2 }, { analysis: 1 }]);
});
