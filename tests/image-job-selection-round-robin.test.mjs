import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { selectNextImageJob } from '../engine/scripts/lib/image-job/job-selection.mjs';
import {
  advanceSheetRoundRobin,
  findSlotClaim,
  sheetRoundRobin
} from '../engine/scripts/lib/image-job/pool-context.mjs';

const item = (key, sheetName) => ({
  key,
  sheetName,
  assetFingerprint: `asset-${key}`,
  assetInputFingerprint: `asset-input-${key}`,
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
  assetInputFingerprint: `asset-input-${key}`,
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

test('an explicitly requeued no-image claim remains selectable despite its audit attempt history', async () => {
  const first = queue.items[0];
  const progress = {
    version: 3,
    routingFingerprint: 'test',
    items: {
      [first.key]: {
        attemptLedger: {
          builtin: {
            inputFingerprint: `prompt-${first.key}`,
            attempts: 2,
            lastError: '',
            updatedAt: '2026-09-14T00:00:00.000Z'
          }
        }
      }
    }
  };

  const next = await selection({ progress, startSheetIndex: 0 });
  assert.equal(next.selected.item.key, first.key);
  assert.equal(next.selected.builtinAttempt.attempts, 2);
});

test('legacy selection never accepts a completed result with an unproven asset input identity', async () => {
  const candidate = queue.items[0];
  const result = await selectNextImageJob({
    queue: { items: [candidate] },
    onlyKey: '',
    builtinPromptBatch: { enabledSheets: ['角色'] },
    builtinPromptSpecByKey: new Map([[candidate.key, { status: 'configured' }]]),
    builtinPromptFingerprintByKey: new Map([[candidate.key, `prompt-${candidate.key}`]]),
    progress: {
      version: 3,
      routingFingerprint: 'test',
      items: {
        [candidate.key]: {
          status: 'completed',
          backend: 'builtin',
          outputPath: candidate.outputPath,
          inputFingerprint: candidate.inputFingerprint,
          assetFingerprint: candidate.assetFingerprint,
          assetInputFingerprint: 'changed-asset-input',
          builtinPromptFingerprint: `prompt-${candidate.key}`
        }
      }
    },
    generationQuota: { limitReached: false, claimedKeys: new Set() },
    resolveImageOutput: (relative) => ({
      relative,
      absolute: path.resolve('.test-image-job-outputs', relative.replaceAll('/', '_'))
    }),
    validPngFile: async () => true,
    sheetOrder: ['角色'],
    startSheetIndex: 0
  });

  assert.equal(result.completed, 0);
  assert.equal(result.selected.item.key, candidate.key);
});

test('ordinary selection never reclaims a quarantined or integrity-blocked asset', async () => {
  for (const blockedState of [
    { status: 'quarantined' },
    { status: 'completed', integrityState: 'integrity_blocked' }
  ]) {
    const first = queue.items[0];
    const next = await selection({
      progress: {
        version: 3,
        routingFingerprint: 'test',
        items: {
          [first.key]: {
            backend: 'builtin',
            inputFingerprint: first.inputFingerprint,
            assetFingerprint: first.assetFingerprint,
            assetInputFingerprint: first.assetInputFingerprint,
            builtinPromptFingerprint: `prompt-${first.key}`,
            ...blockedState
          }
        }
      },
      startSheetIndex: 0
    });
    assert.equal(next.selected.item.key, '角色:2');
    assert.equal(next.blocked, 1);
  }
});

test('ordinary selection fails closed on an unknown persisted result status', async () => {
  const first = queue.items[0];
  let outputProbeCount = 0;
  await assert.rejects(
    selectNextImageJob({
      queue: { items: [first] },
      onlyKey: '',
      builtinPromptBatch: { enabledSheets: ['角色'] },
      builtinPromptSpecByKey: new Map([[first.key, { status: 'configured' }]]),
      builtinPromptFingerprintByKey: new Map([[first.key, `prompt-${first.key}`]]),
      progress: {
        version: 3,
        routingFingerprint: 'test',
        items: {
          [first.key]: {
            status: 'future_state',
            backend: 'builtin',
            inputFingerprint: 'stale-input',
            assetFingerprint: 'stale-asset',
            assetInputFingerprint: 'stale-asset-input'
          }
        }
      },
      generationQuota: { limitReached: false, claimedKeys: new Set() },
      resolveImageOutput: (relative) => ({
        relative,
        absolute: path.resolve('.test-image-job-outputs', relative.replaceAll('/', '_'))
      }),
      validPngFile: async () => {
        outputProbeCount += 1;
        return false;
      },
      sheetOrder: ['角色'],
      startSheetIndex: 0
    }),
    /结果状态无法证明/u
  );
  assert.equal(outputProbeCount, 0);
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
      assetInputFingerprint: candidate.assetInputFingerprint,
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

test('pool rotation is bound to active scope item keys instead of every enabled sheet', () => {
  const role = { key: '角色:CHAR-001', sheetName: '角色' };
  const scene = { key: '场景:SCENE-001', sheetName: '场景' };
  const outside = { key: '道具:PROP-001', sheetName: '道具' };
  const context = {
    queue: { activeScope: { itemKeys: [scene.key, role.key] } },
    itemByKey: new Map([role, scene, outside].map((item) => [item.key, item]))
  };
  const progress = {
    builtinSheetRoundRobin: {
      version: 1,
      enabledSheets: ['角色', '场景', '道具'],
      nextSheetIndex: 2
    }
  };

  const first = sheetRoundRobin({ context, progress });
  assert.deepEqual(first.sheets, ['场景', '角色']);
  assert.equal(first.startSheetIndex, 0);
  advanceSheetRoundRobin({ progress, rotation: first, item: scene });
  assert.deepEqual(progress.builtinSheetRoundRobin, {
    version: 2,
    itemKeys: [scene.key, role.key],
    nextSheetIndex: 1
  });
  assert.equal(sheetRoundRobin({ context, progress }).startSheetIndex, 1);

  context.queue.activeScope.itemKeys = [role.key];
  assert.deepEqual(sheetRoundRobin({ context, progress }), {
    itemKeys: [role.key],
    sheets: ['角色'],
    startSheetIndex: 0
  });
});

test('slot claim recovery requires and enforces the active scope keys', () => {
  const executionId = 'execution-scope-bound';
  const progress = {
    items: {
      '角色:CHAR-001': {
        status: 'generating',
        backend: 'builtin',
        workerExecutionId: executionId,
        workerSlot: 1,
        workerReceiptNonce: 'claim-one'
      }
    }
  };

  assert.throws(
    () => findSlotClaim({ progress, executionId, slot: 1 }),
    /缺少严格的活动范围/u
  );
  assert.throws(
    () => findSlotClaim({
      progress,
      executionId,
      slot: 1,
      allowedKeys: new Set(['场景:SCENE-001'])
    }),
    /当前活动范围外/u
  );
  assert.deepEqual(findSlotClaim({
    progress,
    executionId,
    slot: 1,
    allowedKeys: new Set(['角色:CHAR-001'])
  }), {
    key: '角色:CHAR-001',
    state: progress.items['角色:CHAR-001']
  });
});
