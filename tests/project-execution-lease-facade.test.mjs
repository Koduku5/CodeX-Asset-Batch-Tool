import assert from 'node:assert/strict';
import test from 'node:test';

import { createProjectExecutionLeaseFacade } from '../src/server/project-execution-lease-facade.mjs';

const ACTION_PHASE = Object.freeze({
  'environment-check': 'split',
  split: 'split',
  'analyze-screenplay': 'analysis',
  'build-world-overview': 'world-overview',
  'complete-asset-visual-specs': 'asset-visual-specs',
  'finalize-after-confirmation': 'asset-visual-specs',
  'validate-and-build-workbook': 'excel',
  'build-scoped-workbook': 'split',
  'build-builtin-queue': 'excel',
  'classify-prompt-branches': 'excel',
  'run-full-pipeline': 'split',
  'run-split-stage': 'split',
  'run-analysis-stage': 'analysis',
  'run-world-overview-stage': 'world-overview',
  'run-asset-visual-specs-stage': 'asset-visual-specs',
  'run-excel-stage': 'excel'
});

test('pipeline and prepared ImageGen claims preserve their exact lease contracts', () => {
  const claims = [];
  const facade = createProjectExecutionLeaseFacade({
    claim: (request) => {
      claims.push(request);
      return request;
    },
    renew: () => assert.fail('renew must not run while claiming'),
    now: () => assert.fail('now must not run while claiming'),
    builtinLeaseMs: 900_000
  });

  for (const [action, phase] of Object.entries(ACTION_PHASE)) {
    assert.deepEqual(facade.acquirePipelineTask({ projectId: 'project-a', action }), {
      projectId: 'project-a',
      owner: 'pipeline',
      state: 'queued',
      phase,
      label: '本地流水线任务',
      action
    });
  }
  assert.equal(
    facade.acquirePipelineTask({ projectId: 'project-a', action: 'unknown-action' }).phase,
    'operation'
  );
  assert.deepEqual(
    facade.beginBuiltinImagegen({ projectId: 'project-a', executionId: 'execution-a' }),
    {
      projectId: 'project-a',
      executionId: 'execution-a',
      owner: 'builtin-imagegen',
      state: 'prepared',
      phase: 'generation',
      label: '等待内置 ImageGen 接管'
    }
  );
  assert.equal(claims.length, Object.keys(ACTION_PHASE).length + 2);
});

test('builtin ImageGen renewal forwards one validated clock reading and the exact lease patch', async () => {
  const context = Object.freeze({ owner: 'builtin-imagegen', token: 'lease-token' });
  let nowCalls = 0;
  const renewCalls = [];
  const facade = createProjectExecutionLeaseFacade({
    claim: () => assert.fail('claim must not run while renewing'),
    renew: async (...args) => {
      renewCalls.push(args);
      return { renewed: true };
    },
    now: () => {
      nowCalls += 1;
      return new Date('2026-08-28T01:02:03.000Z');
    },
    builtinLeaseMs: 900_000
  });

  assert.deepEqual(await facade.renewBuiltinImagegen(context), { renewed: true });
  assert.equal(nowCalls, 1);
  assert.deepEqual(renewCalls, [[context, {
    state: 'running',
    phase: 'generation',
    label: '内置 ImageGen 批量出图',
    expiresAt: '2026-08-28T01:17:03.000Z'
  }]]);
});

test('builtin ImageGen renewal fails before persistence for invalid authority or time', async () => {
  let renewCalls = 0;
  const makeFacade = (now) => createProjectExecutionLeaseFacade({
    claim: () => assert.fail('claim must not run while renewing'),
    renew: async () => {
      renewCalls += 1;
    },
    now,
    builtinLeaseMs: 900_000
  });

  const validClock = () => new Date('2026-08-28T01:02:03.000Z');
  await assert.rejects(
    makeFacade(validClock).renewBuiltinImagegen(null),
    /builtin ImageGen execution context is required/u
  );
  await assert.rejects(
    makeFacade(validClock).renewBuiltinImagegen({ owner: 'pipeline' }),
    /builtin ImageGen execution context is required/u
  );
  await assert.rejects(
    makeFacade(() => new Date(Number.NaN)).renewBuiltinImagegen({ owner: 'builtin-imagegen' }),
    /now must return a valid Date/u
  );
  await assert.rejects(
    makeFacade(() => '2026-08-28').renewBuiltinImagegen({ owner: 'builtin-imagegen' }),
    /now must return a valid Date/u
  );
  assert.equal(renewCalls, 0);
});
