import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateGenerationOperation,
  GENERATION_CONTROL_OPERATIONS as O,
  GENERATION_SAFE_DRAIN_GALLERY_MESSAGE
} from '../src/server/builtin-generation/supervisor-policy.mjs';
const ALL = Object.values(O);
const READ = [O.READ_OFFICIAL_GALLERY, O.EDIT_NEXT_BATCH_DRAFT];
const GALLERY = [O.CREATE_GALLERY_BATCH, O.CONTINUE_EXISTING_GALLERY_BATCH];
const run = (phase, overrides = {}) => ({
  phase,
  desiredState: phase.startsWith('cancelling') ? 'cancelled'
    : ['pausing', 'paused'].includes(phase) ? 'paused' : 'running',
  projectIntegrityBlocked: false,
  pendingRebuildConfig: phase === 'cancelling_rebuild' ? { version: 1 } : null,
  ...overrides
});
const expectMatrix = (phase, allowed) => {
  const expected = new Set(allowed);
  for (const operation of ALL) {
    const decision = evaluateGenerationOperation({ run: run(phase), operation });
    assert.equal(decision.allowed, expected.has(operation), `${phase}:${operation}`);
    if (!decision.allowed) {
      assert.equal(Boolean(decision.code && decision.message), true, `${phase}:${operation}`);
    }
  }
};
test('the frozen operation matrix covers every allowed and forbidden action', () => {
  const controllable = [...READ, ...GALLERY, O.CANCEL, O.REBUILD];
  expectMatrix('generating', [...controllable, O.PAUSE]);
  expectMatrix('pausing', controllable);
  expectMatrix('paused', [...controllable, O.CONTINUE]);
  expectMatrix('cancelling', [...READ, O.CONTINUE_EXISTING_GALLERY_BATCH]);
  expectMatrix('cancelling_rebuild', [
    ...READ, O.CONTINUE_EXISTING_GALLERY_BATCH, O.CANCEL_PENDING_REBUILD
  ]);
  for (const phase of [
    'waiting-safe-stop', 'preparing', 'classifying', 'queue-ready', 'dispatching',
    'recovering', 'recovering-output', 'attention-required'
  ]) {
    assert.equal(evaluateGenerationOperation({ run: run(phase), operation: O.PAUSE }).allowed, true);
    assert.equal(evaluateGenerationOperation({
      run: run(phase), operation: O.START_ORDINARY_BATCH
    }).allowed, false);
  }
});

test('safe drain keeps existing Gallery work but rejects each new Gallery batch exactly', () => {
  for (const current of [
    run('cancelling'), run('cancelling_rebuild'),
    run('generating', { desiredState: 'cancelled' })
  ]) {
    assert.equal(evaluateGenerationOperation({
      run: current, operation: O.CONTINUE_EXISTING_GALLERY_BATCH
    }).allowed, true);
    assert.deepEqual(evaluateGenerationOperation({
      run: current, operation: O.CREATE_GALLERY_BATCH
    }), {
      allowed: false,
      code: 'GALLERY_CREATION_DURING_SAFE_DRAIN',
      message: GENERATION_SAFE_DRAIN_GALLERY_MESSAGE
    });
  }
});

test('project integrity and unknown states fail closed without hiding official output', () => {
  const blocked = run('generating', { projectIntegrityBlocked: true });
  for (const operation of ALL) {
    const decision = evaluateGenerationOperation({ run: blocked, operation });
    assert.equal(decision.allowed, READ.includes(operation), operation);
    if (!decision.allowed) assert.equal(decision.code, 'PROJECT_INTEGRITY_BLOCKED');
  }
  const unknown = run('future_generation_state');
  for (const operation of ALL) {
    const decision = evaluateGenerationOperation({ run: unknown, operation });
    assert.equal(decision.allowed, operation === O.READ_OFFICIAL_GALLERY, operation);
    if (!decision.allowed) assert.equal(decision.code, 'GENERATION_STATE_UNKNOWN');
  }
  assert.equal(evaluateGenerationOperation({ run: unknown, operation: 'future' }).code,
    'GENERATION_OPERATION_UNKNOWN');
});

test('idle and terminal states release only next-work gates', () => {
  const released = [
    O.START_ORDINARY_BATCH, O.REGISTER_EXTERNAL_ASSET_TABLE,
    O.REPLACE_EXTERNAL_ASSET_TABLE, O.DELETE_PROJECT, O.CREATE_GALLERY_BATCH
  ];
  for (const current of [null, run('completed')]) {
    for (const operation of released) {
      assert.equal(evaluateGenerationOperation({ run: current, operation }).allowed, true);
    }
    assert.equal(evaluateGenerationOperation({ run: current, operation: O.CONTINUE }).allowed, false);
  }
});

test('unresolved quarantines keep registry replacement and project deletion blocked', () => {
  const blocked = run('completed_with_blocked', {
    desiredState: 'running',
    blockedCount: 1,
    quarantinedResults: [{ version: 1 }]
  });
  for (const operation of [
    O.READ_OFFICIAL_GALLERY,
    O.EDIT_NEXT_BATCH_DRAFT,
    O.CREATE_GALLERY_BATCH,
    O.CONTINUE_EXISTING_GALLERY_BATCH,
    O.START_ORDINARY_BATCH
  ]) {
    assert.equal(evaluateGenerationOperation({ run: blocked, operation }).allowed, true);
  }
  for (const operation of [
    O.REGISTER_EXTERNAL_ASSET_TABLE,
    O.REPLACE_EXTERNAL_ASSET_TABLE,
    O.DELETE_PROJECT
  ]) {
    assert.deepEqual(evaluateGenerationOperation({ run: blocked, operation }), {
      allowed: false,
      code: 'UNRESOLVED_QUARANTINE_RESULTS',
      message: '安全阻断结果尚未处理；解决或明确放弃前禁止替换资产表或删除项目。'
    });
  }
});
