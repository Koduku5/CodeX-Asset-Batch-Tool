import assert from 'node:assert/strict';
import test from 'node:test';

import { createQuarantinedResult } from '../src/server/builtin-generation/quarantined-result-contract.mjs';
import {
  createUnavailableQuarantineActionResolver,
  validateQuarantineActionResolution
} from '../src/server/builtin-generation/quarantine-action-resolver.mjs';

const blocked = createQuarantinedResult({
  claimId: 'claim-a',
  executionId: 'execution-a',
  lane: 'generation',
  assetKey: '角色:CHR-001',
  reasonCode: 'CLAIM_ID_MISMATCH',
  message: 'claim mismatch',
  createdAt: '2026-08-20T08:00:00.000Z'
});

test('recheck resolution can only retain or commit the existing image without a retry', () => {
  const retained = validateQuarantineActionResolution({
    version: 1,
    action: 'recheck_quarantined_result',
    claimId: 'claim-a',
    outcome: 'retained',
    quarantinedResults: [blocked],
    projectIntegrityBlocked: false,
    terminalPhase: 'completed_with_blocked',
    targetedRetryQueued: false
  }, {
    action: 'recheck_quarantined_result',
    claimId: 'claim-a',
    expectedQuarantinedResults: [blocked]
  });
  assert.equal(retained.outcome, 'retained');
  assert.throws(
    () => validateQuarantineActionResolution({
      ...retained,
      targetedRetryQueued: true
    }, {
      action: 'recheck_quarantined_result',
      claimId: 'claim-a',
      expectedQuarantinedResults: [blocked]
    }),
    (error) => error.code === 'QUARANTINE_RESOLUTION_INVALID'
  );
});

test('discard resolution must echo the confirmed targeted retry decision', () => {
  const resolution = validateQuarantineActionResolution({
    version: 1,
    action: 'discard_quarantined_result',
    claimId: 'claim-a',
    outcome: 'discarded_requeued',
    quarantinedResults: [],
    projectIntegrityBlocked: false,
    terminalPhase: 'completed_with_failures',
    targetedRetryQueued: true
  }, {
    action: 'discard_quarantined_result',
    claimId: 'claim-a',
    requeue: true,
    expectedQuarantinedResults: [blocked]
  });
  assert.equal(resolution.targetedRetryQueued, true);
  assert.throws(
    () => validateQuarantineActionResolution({
      ...resolution,
      outcome: 'discarded_closed',
      targetedRetryQueued: false
    }, {
      action: 'discard_quarantined_result',
      claimId: 'claim-a',
      requeue: true,
      expectedQuarantinedResults: [blocked]
    }),
    (error) => error.code === 'QUARANTINE_RESOLUTION_INVALID'
  );
  const closed = validateQuarantineActionResolution({
    ...resolution,
    outcome: 'discarded_closed',
    targetedRetryQueued: false
  }, {
    action: 'discard_quarantined_result',
    claimId: 'claim-a',
    requeue: false,
    expectedQuarantinedResults: [blocked]
  });
  assert.equal(closed.outcome, 'discarded_closed');
});

test('a single quarantine action cannot erase another claim or lower a remaining project block', () => {
  const formalConflict = createQuarantinedResult({
    claimId: 'claim-formal',
    executionId: 'execution-a',
    lane: 'generation',
    assetKey: '角色:CHR-002',
    reasonCode: 'FORMAL_OUTPUT_HASH_CONFLICT',
    message: 'formal output conflict',
    createdAt: '2026-08-20T08:00:01.000Z'
  });
  const expectedQuarantinedResults = [blocked, formalConflict];
  const base = {
    version: 1,
    action: 'discard_quarantined_result',
    claimId: 'claim-a',
    outcome: 'discarded_closed',
    quarantinedResults: [formalConflict],
    projectIntegrityBlocked: true,
    terminalPhase: 'completed_with_blocked',
    targetedRetryQueued: false
  };
  assert.equal(validateQuarantineActionResolution(base, {
    action: 'discard_quarantined_result',
    claimId: 'claim-a',
    requeue: false,
    expectedQuarantinedResults
  }).projectIntegrityBlocked, true);
  assert.throws(
    () => validateQuarantineActionResolution({
      ...base,
      quarantinedResults: []
    }, {
      action: 'discard_quarantined_result',
      claimId: 'claim-a',
      requeue: false,
      expectedQuarantinedResults
    }),
    (error) => error.code === 'QUARANTINE_RESOLUTION_INVALID'
  );
  assert.throws(
    () => validateQuarantineActionResolution({
      ...base,
      projectIntegrityBlocked: false
    }, {
      action: 'discard_quarantined_result',
      claimId: 'claim-a',
      requeue: false,
      expectedQuarantinedResults
    }),
    (error) => error.code === 'QUARANTINE_RESOLUTION_INVALID'
  );
});

test('production fallback fails closed instead of adopting or regenerating a result', async () => {
  const resolver = createUnavailableQuarantineActionResolver();
  await assert.rejects(
    resolver.recheckQuarantinedResult({}),
    (error) => error.code === 'QUARANTINE_ACTION_UNAVAILABLE' && error.status === 503
  );
  await assert.rejects(
    resolver.discardQuarantinedResult({}),
    (error) => error.code === 'QUARANTINE_ACTION_UNAVAILABLE' && error.status === 503
  );
});
