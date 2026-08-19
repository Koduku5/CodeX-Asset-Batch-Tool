import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { selectNextImageJob } from '../engine/scripts/lib/image-job/job-selection.mjs';

const item = (key, sheetName) => ({
  key,
  sheetName,
  assetFingerprint: `asset-${key}`,
  inputFingerprint: `input-${key}`,
  outputPath: `输出/资产图/${key}.png`
});

const queue = {
  items: [
    item('角色:1', '角色'),
    item('角色:2', '角色'),
    item('场景:1', '场景'),
    item('场景:2', '场景')
  ]
};

const generating = (key) => ({
  status: 'generating',
  backend: 'builtin',
  assetFingerprint: `asset-${key}`,
  builtinPromptFingerprint: `prompt-${key}`
});

const selection = async ({ progress, startSheetIndex }) => selectNextImageJob({
  queue,
  onlyKey: '',
  builtinPromptBatch: { enabledSheets: ['角色', '场景'] },
  builtinPromptSpecByKey: new Map(queue.items.map((candidate) => [candidate.key, { status: 'configured' }])),
  builtinPromptFingerprintByKey: new Map(queue.items.map((candidate) => [candidate.key, `prompt-${candidate.key}`])),
  progress,
  generationQuota: { limitReached: false, claimedKeys: new Set() },
  resolveImageOutput: (relative) => ({ relative, absolute: path.resolve('.test-image-job-outputs', relative.replaceAll('/', '_')) }),
  validPngFile: async () => false,
  sheetOrder: ['角色', '场景'],
  startSheetIndex
});

test('selected normal categories round-robin instead of exhausting the first sheet', async () => {
  const progress = { version: 3, routingFingerprint: 'test', items: {} };
  const first = await selection({ progress, startSheetIndex: 0 });
  assert.equal(first.selected.item.key, '角色:1');

  progress.items['角色:1'] = generating('角色:1');
  const second = await selection({ progress, startSheetIndex: 1 });
  assert.equal(second.selected.item.key, '场景:1');

  progress.items['场景:1'] = generating('场景:1');
  const third = await selection({ progress, startSheetIndex: 0 });
  assert.equal(third.selected.item.key, '角色:2');
});

test('round-robin skips an exhausted selected category without stalling other categories', async () => {
  const progress = {
    version: 3,
    routingFingerprint: 'test',
    items: {
      '场景:1': generating('场景:1'),
      '场景:2': generating('场景:2')
    }
  };
  const next = await selection({ progress, startSheetIndex: 1 });
  assert.equal(next.selected.item.key, '角色:1');
});

test('pooled selection stops probing outputs as soon as the next claim is known', async () => {
  let sheetReadCount = 0;
  const largeQueue = {
    items: Array.from({ length: 10_000 }, (_, index) => {
      const candidate = item(`角色:${index + 1}`, '角色');
      Object.defineProperty(candidate, 'sheetName', {
        enumerable: true,
        get: () => {
          sheetReadCount += 1;
          return '角色';
        }
      });
      return candidate;
    })
  };
  const progressItems = Object.fromEntries(largeQueue.items.slice(1).map((candidate) => [
    candidate.key,
    {
      status: 'completed',
      backend: 'builtin',
      assetFingerprint: candidate.assetFingerprint,
      builtinPromptFingerprint: `prompt-${candidate.key}`,
      outputPath: candidate.outputPath
    }
  ]));
  let outputProbeCount = 0;
  const startedAt = performance.now();
  const next = await selectNextImageJob({
    queue: largeQueue,
    onlyKey: '',
    builtinPromptBatch: { enabledSheets: ['角色'] },
    builtinPromptSpecByKey: new Map(largeQueue.items.map((candidate) => [candidate.key, { status: 'configured' }])),
    builtinPromptFingerprintByKey: new Map(largeQueue.items.map((candidate) => [candidate.key, `prompt-${candidate.key}`])),
    progress: { version: 3, routingFingerprint: 'large', items: progressItems },
    generationQuota: { limitReached: false, claimedKeys: new Set() },
    resolveImageOutput: (relative) => ({
      relative,
      absolute: path.resolve('.test-image-job-outputs', relative.replaceAll('/', '_'))
    }),
    validPngFile: async () => {
      outputProbeCount += 1;
      return false;
    },
    sheetOrder: ['角色', '场景'],
    stopAfterSelection: true
  });
  assert.equal(next.selected.item.key, '角色:1');
  assert.equal(outputProbeCount, 0);
  assert.ok(sheetReadCount < 10, `pooled round-robin inspected ${sheetReadCount} sheet labels`);
  assert.ok(performance.now() - startedAt < 250, '10k pooled claim selection should remain bounded');
});
