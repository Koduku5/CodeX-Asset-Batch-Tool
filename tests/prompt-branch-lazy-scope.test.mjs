import assert from 'node:assert/strict';
import test from 'node:test';

import {
  LazyClassificationScopeError,
  canExpandLazyClassificationScope,
  classificationWindowSize,
  selectLazyClassificationScope
} from '../src/server/prompt-branch-classification/lazy-scope.mjs';

const confirmedAt = '2026-08-27T01:02:03.000Z';
const sha = (digit) => digit.repeat(64);
const candidate = (index, patch = {}) => ({
  key: `角色:CHAR-${String(index).padStart(3, '0')}`,
  assetFingerprint: sha(String(index % 10)),
  assetInputFingerprint: sha(String((index + 1) % 10)),
  hasValidCurrentImage: false,
  integrityState: 'clear',
  ...patch
});
const persistedScope = (keys, patch = {}) => ({
  version: 2,
  batchConfirmedAt: confirmedAt,
  itemKeys: keys,
  hasMore: true,
  cursor: keys.length,
  candidateFingerprint: sha('f'),
  ...patch
});
const closedWindow = (scopeOrKeys, desiredState = 'running', startCursor = 0, {
  targetSuccessCount = null,
  successfulCount = 0,
  results = null
} = {}) => {
  const scope = Array.isArray(scopeOrKeys) ? persistedScope(scopeOrKeys) : scopeOrKeys;
  return ({
    scope,
    startCursor,
    desiredState,
    targetSuccessCount,
    successfulCount,
    items: scope.itemKeys.map((key, index) => ({
      key,
      result: results?.[index] ?? ['classification_failed', 'generation_failed', 'protected_recovery'][index % 3]
    }))
  });
};
const input = (patch = {}) => ({
  scopeVersion: 2,
  batchConfirmedAt: confirmedAt,
  completionPolicy: 'incremental',
  generationLimit: 5,
  analysisConcurrency: 3,
  cursor: 0,
  candidates: Array.from({ length: 10 }, (_, index) => candidate(index + 1)),
  previousWindow: null,
  ...patch
});

test('unlimited classification windows use the bounded concurrency formula', () => {
  assert.equal(classificationWindowSize(1), 16);
  assert.equal(classificationWindowSize(4), 16);
  assert.equal(classificationWindowSize(5), 20);
  assert.equal(classificationWindowSize(8), 32);
  assert.equal(classificationWindowSize(12), 32);
  assert.throws(
    () => classificationWindowSize(0),
    (error) => error instanceof LazyClassificationScopeError
      && error.code === 'INVALID_LAZY_SCOPE_INPUT'
  );
});

test('finite incremental selection skips valid images and unresolved integrity blocks while filling quota', () => {
  const candidates = [
    candidate(1, { hasValidCurrentImage: true }),
    candidate(2, { integrityState: 'integrity_blocked' }),
    candidate(3),
    candidate(4, { hasValidCurrentImage: true }),
    candidate(5),
    candidate(6)
  ];
  const scope = selectLazyClassificationScope(input({ generationLimit: 2, candidates }));

  assert.deepEqual(scope, {
    version: 2,
    batchConfirmedAt: confirmedAt,
    itemKeys: ['角色:CHAR-003', '角色:CHAR-005'],
    hasMore: true,
    cursor: 5,
    candidateFingerprint: scope.candidateFingerprint
  });
  assert.match(scope.candidateFingerprint, /^[a-f0-9]{64}$/u);
  assert.equal(Object.isFrozen(scope), true);
  assert.equal(Object.isFrozen(scope.itemKeys), true);
  assert.equal(candidates[0].hasValidCurrentImage, true);
});

test('finite rebuild binds the first N targets even when an item is valid or integrity blocked', () => {
  const candidates = [
    candidate(1, { hasValidCurrentImage: true }),
    candidate(2, { integrityState: 'integrity_blocked' }),
    candidate(3)
  ];
  const scope = selectLazyClassificationScope(input({
    scopeVersion: 1,
    completionPolicy: 'rebuild',
    generationLimit: 2,
    candidates
  }));

  assert.deepEqual(scope.itemKeys, ['角色:CHAR-001', '角色:CHAR-002']);
  assert.equal(scope.version, 1);
  assert.equal(scope.cursor, 2);
  assert.equal(scope.hasMore, false);

  assert.throws(
    () => selectLazyClassificationScope(input({
      completionPolicy: 'rebuild',
      scopeVersion: 1,
      generationLimit: 2,
      cursor: scope.cursor,
      candidates,
      previousWindow: closedWindow(scope, 'running', 0, { targetSuccessCount: 2 })
    })),
    (error) => error instanceof LazyClassificationScopeError
      && error.code === 'FIXED_REBUILD_SCOPE'
  );
});

test('unlimited scope advances by cursor only after a running prior window safely closes', () => {
  const candidates = Array.from({ length: 40 }, (_, index) => candidate(index + 1));
  const first = selectLazyClassificationScope(input({
    generationLimit: 0,
    analysisConcurrency: 4,
    candidates
  }));
  assert.equal(first.itemKeys.length, 16);
  assert.equal(first.cursor, 16);
  assert.equal(first.hasMore, true);

  const second = selectLazyClassificationScope(input({
    generationLimit: 0,
    analysisConcurrency: 4,
    cursor: first.cursor,
    candidates,
    previousWindow: closedWindow(first)
  }));
  assert.equal(second.itemKeys.length, 16);
  assert.equal(second.itemKeys[0], '角色:CHAR-017');
  assert.equal(second.cursor, 32);
  assert.equal(second.hasMore, true);
  assert.equal(second.candidateFingerprint, first.candidateFingerprint);
});

test('window expansion requires running intent and terminal or protected state for every prior item', () => {
  const candidates = Array.from({ length: 20 }, (_, index) => candidate(index + 1));
  const first = selectLazyClassificationScope(input({
    generationLimit: 0,
    analysisConcurrency: 4,
    candidates
  }));
  const safe = closedWindow(first);
  assert.equal(canExpandLazyClassificationScope(safe), true);
  assert.equal(canExpandLazyClassificationScope({ ...safe, desiredState: 'paused' }), false);

  const pending = structuredClone(safe);
  pending.items[1] = {
    ...pending.items[1],
    result: 'not_terminal'
  };
  assert.throws(
    () => canExpandLazyClassificationScope(pending),
    (error) => error instanceof LazyClassificationScopeError
      && error.code === 'INVALID_LAZY_SCOPE_INPUT'
  );
});

test('candidate fingerprint is deterministic, ordered, and sensitive to eligibility evidence', () => {
  const original = input();
  const first = selectLazyClassificationScope(original);
  const same = selectLazyClassificationScope(structuredClone(original));
  assert.equal(same.candidateFingerprint, first.candidateFingerprint);

  const reordered = structuredClone(original);
  [reordered.candidates[0], reordered.candidates[1]] = [
    reordered.candidates[1], reordered.candidates[0]
  ];
  assert.notEqual(
    selectLazyClassificationScope(reordered).candidateFingerprint,
    first.candidateFingerprint
  );

  const newlyBlocked = structuredClone(original);
  newlyBlocked.candidates[0].integrityState = 'integrity_blocked';
  assert.notEqual(
    selectLazyClassificationScope(newlyBlocked).candidateFingerprint,
    first.candidateFingerprint
  );
});

test('scope expansion is bound to the prior cursor, candidate snapshot and exact item identities', () => {
  const candidates = Array.from({ length: 40 }, (_, index) => candidate(index + 1));
  const first = selectLazyClassificationScope(input({
    generationLimit: 0,
    analysisConcurrency: 4,
    candidates
  }));
  const valid = closedWindow(first);

  for (const forged of [
    { ...valid, scope: { ...valid.scope, cursor: first.cursor - 1 } },
    { ...valid, scope: { ...valid.scope, candidateFingerprint: sha('e') } },
    {
      ...valid,
      scope: {
        ...valid.scope,
        itemKeys: [...valid.scope.itemKeys.slice(0, -1), '角色:CHAR-040']
      },
      items: [...valid.items.slice(0, -1), {
        key: '角色:CHAR-040',
        result: 'classification_failed'
      }]
    }
  ]) {
    assert.throws(
      () => selectLazyClassificationScope(input({
        generationLimit: 0,
        analysisConcurrency: 4,
        cursor: first.cursor,
        candidates,
        previousWindow: forged
      })),
      (error) => error instanceof LazyClassificationScopeError
        && error.code === 'SCOPE_EXPANSION_IDENTITY_MISMATCH'
    );
  }
});

test('an incremental scope with no eligible candidates advances to the end without Agent work', () => {
  const candidates = [
    candidate(1, { hasValidCurrentImage: true }),
    candidate(2, { integrityState: 'integrity_blocked' })
  ];
  const scope = selectLazyClassificationScope(input({ candidates }));
  assert.deepEqual(scope.itemKeys, []);
  assert.equal(scope.cursor, candidates.length);
  assert.equal(scope.hasMore, false);
});

test('lazy scope contracts reject extra fields, duplicate identities, invalid cursors and forged expansion state', () => {
  assert.throws(
    () => selectLazyClassificationScope({ ...input(), extra: true }),
    (error) => error instanceof LazyClassificationScopeError
      && error.code === 'INVALID_LAZY_SCOPE_INPUT'
  );
  assert.throws(
    () => selectLazyClassificationScope(input({
      batchConfirmedAt: '2026-08-27T09:02:03+08:00'
    })),
    (error) => error instanceof LazyClassificationScopeError
      && error.code === 'INVALID_LAZY_SCOPE_INPUT'
  );
  assert.throws(
    () => selectLazyClassificationScope(input({ candidates: [candidate(1), candidate(1)] })),
    /candidate identity or eligibility/u
  );
  assert.throws(
    () => selectLazyClassificationScope(input({
      cursor: 11,
      previousWindow: closedWindow(persistedScope(['角色:CHAR-001'], { cursor: 11 }))
    })),
    /cursor is outside/u
  );
  assert.throws(
    () => selectLazyClassificationScope(input({ cursor: 1, previousWindow: null })),
    /only an expanded scope/u
  );
  assert.throws(
    () => canExpandLazyClassificationScope({
      desiredState: 'running',
      scope: persistedScope(['角色:CHAR-001']),
      startCursor: 0,
      targetSuccessCount: null,
      successfulCount: 0,
      items: [{
        key: '角色:CHAR-001',
        result: 'classification_failed',
        untrusted: true
      }]
    }),
    /previousWindow item state is invalid/u
  );
});

test('finite incremental success quota backfills only the proven-success deficit', () => {
  const candidates = Array.from({ length: 5 }, (_, index) => candidate(index + 1));
  const first = selectLazyClassificationScope(input({ generationLimit: 2, candidates }));
  const second = selectLazyClassificationScope(input({
    generationLimit: 2,
    cursor: first.cursor,
    candidates,
    previousWindow: closedWindow(first, 'running', 0, {
      targetSuccessCount: 2,
      successfulCount: 1,
      results: ['generation_succeeded', 'integrity_blocked']
    })
  }));

  assert.deepEqual(second.itemKeys, ['角色:CHAR-003']);
  assert.equal(second.cursor, 3);
  assert.equal(second.hasMore, true);
});

test('finite incremental scope does not expand after reaching its success target', () => {
  const candidates = Array.from({ length: 5 }, (_, index) => candidate(index + 1));
  const first = selectLazyClassificationScope(input({ generationLimit: 2, candidates }));
  const completed = closedWindow(first, 'running', 0, {
    targetSuccessCount: 2,
    successfulCount: 2,
    results: ['generation_succeeded', 'generation_succeeded']
  });

  assert.equal(canExpandLazyClassificationScope(completed), false);
  assert.throws(
    () => selectLazyClassificationScope(input({
      generationLimit: 2,
      cursor: first.cursor,
      candidates,
      previousWindow: completed
    })),
    (error) => error instanceof LazyClassificationScopeError
      && error.code === 'SUCCESS_TARGET_REACHED'
  );
});

test('finite incremental failures leave the full success deficit available', () => {
  const candidates = Array.from({ length: 6 }, (_, index) => candidate(index + 1));
  const first = selectLazyClassificationScope(input({ generationLimit: 2, candidates }));
  const second = selectLazyClassificationScope(input({
    generationLimit: 2,
    cursor: first.cursor,
    candidates,
    previousWindow: closedWindow(first, 'running', 0, {
      targetSuccessCount: 2,
      successfulCount: 0,
      results: ['generation_failed', 'quarantined']
    })
  }));

  assert.deepEqual(second.itemKeys, ['角色:CHAR-003', '角色:CHAR-004']);
});

test('finite success quota waits for protected recovery before backfilling', () => {
  const candidates = Array.from({ length: 5 }, (_, index) => candidate(index + 1));
  const first = selectLazyClassificationScope(input({ generationLimit: 2, candidates }));
  const recovering = closedWindow(first, 'running', 0, {
    targetSuccessCount: 2,
    successfulCount: 1,
    results: ['generation_succeeded', 'protected_recovery']
  });

  assert.equal(canExpandLazyClassificationScope(recovering), false);
  assert.throws(
    () => selectLazyClassificationScope(input({
      generationLimit: 2,
      cursor: first.cursor,
      candidates,
      previousWindow: recovering
    })),
    (error) => error instanceof LazyClassificationScopeError
      && error.code === 'SCOPE_EXPANSION_NOT_READY'
  );
});
