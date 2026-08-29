import assert from 'node:assert/strict';
import test from 'node:test';

import {
  RECOVERY_ERROR_CATEGORIES,
  RECOVERY_ERROR_CLASSIFICATION_FIELDS,
  classifyRecoveryError,
  normalizeRecoveryErrorClassification
} from '../src/server/imagegen-recovery/error-classification.mjs';

const recoveryError = (code, options = {}) => Object.assign(
  new Error(options.message ?? code),
  { code, ...options }
);

test('recovery error categories are exact and classifications are strict frozen records', () => {
  assert.deepEqual(RECOVERY_ERROR_CATEGORIES, [
    'deterministic_pre_dispatch',
    'turn_start_uncertain',
    'provider_terminal',
    'provider_rate_limited',
    'authority_not_ready',
    'local_environment_or_persistence',
    'integrity_conflict',
    'user_intervention',
    'unknown'
  ]);
  const result = classifyRecoveryError(
    recoveryError('DETERMINISTIC_PRE_DISPATCH')
  );
  assert.deepEqual(Object.keys(result), RECOVERY_ERROR_CLASSIFICATION_FIELDS);
  assert.equal(result.category, 'deterministic_pre_dispatch');
  assert.equal(Object.isFrozen(result), true);

  assert.throws(
    () => normalizeRecoveryErrorClassification({ ...result, extra: true }),
    /exact enumerable data fields/u
  );
  const missing = { ...result };
  delete missing.status;
  assert.throws(
    () => normalizeRecoveryErrorClassification(missing),
    /exact enumerable data fields/u
  );
  const symbolic = { ...result };
  symbolic[Symbol('extra')] = true;
  assert.throws(
    () => normalizeRecoveryErrorClassification(symbolic),
    /exact enumerable data fields/u
  );
});

test('EPERM, EACCES, EROFS, and ENOSPC are local failures even beside 429 evidence', () => {
  for (const code of ['EPERM', 'EACCES', 'EROFS', 'ENOSPC']) {
    const classified = classifyRecoveryError(recoveryError(code, { status: 429 }));
    assert.equal(
      classified.category,
      'local_environment_or_persistence',
      code
    );
    assert.notEqual(classified.category, 'provider_rate_limited', code);
    assert.equal(classified.code, code);
    assert.equal(classified.status, 429);
  }
});

test('local cause evidence outranks a provider-looking wrapper', () => {
  const cause = recoveryError('EPERM');
  const wrapper = recoveryError('IMAGEGEN_PROVIDER_TERMINAL', {
    providerTerminal: true,
    cause
  });
  const classified = classifyRecoveryError(wrapper);
  assert.equal(classified.category, 'local_environment_or_persistence');
  assert.equal(classified.code, 'EPERM');
  assert.equal(classified.status, null);
});

test('kernel integrity code and specific reasonCode remain valid and outrank local causes', () => {
  const classified = classifyRecoveryError(recoveryError(
    'IMAGEGEN_RECOVERY_INTEGRITY_CONFLICT',
    {
      reasonCode: 'PNG_SHA256_MISMATCH',
      cause: recoveryError('EPERM')
    }
  ));
  assert.equal(classified.category, 'integrity_conflict');
  assert.equal(classified.code, 'PNG_SHA256_MISMATCH');
});

test('user intervention evidence outranks a nested local persistence cause', () => {
  const classified = classifyRecoveryError(recoveryError('MANAGED_THREAD_STEERED', {
    cause: recoveryError('ENOSPC')
  }));
  assert.equal(classified.category, 'user_intervention');
  assert.equal(classified.code, 'MANAGED_THREAD_STEERED');

  const internalShape = classifyRecoveryError(recoveryError(
    'IMAGEGEN_RECOVERY_INTEGRITY_CONFLICT',
    {
      reasonCode: 'MANAGED_THREAD_STEERED',
      cause: recoveryError('EPERM')
    }
  ));
  assert.equal(internalShape.category, 'user_intervention');
  assert.equal(internalShape.code, 'MANAGED_THREAD_STEERED');
});

test('official provider terminal and provider 429 are separate categories', () => {
  assert.equal(
    classifyRecoveryError(recoveryError('IMAGEGEN_PROVIDER_TERMINAL', {
      providerTerminal: true,
      status: 500
    })).category,
    'provider_terminal'
  );
  assert.equal(
    classifyRecoveryError(recoveryError('PROVIDER_RESPONSE', { status: 429 })).category,
    'provider_rate_limited'
  );
  assert.equal(
    classifyRecoveryError(recoveryError('CODEX_IMAGEGEN_PROVIDER_USAGE_LIMIT')).category,
    'provider_rate_limited'
  );
});

test('unrelated conflict suffixes and unproven HTTP 429 fail closed as unknown', () => {
  assert.equal(
    classifyRecoveryError(recoveryError('DATABASE_WRITE_CONFLICT')).category,
    'unknown'
  );
  assert.equal(
    classifyRecoveryError(recoveryError('LOCAL_HTTP_RESPONSE', { status: 429 })).category,
    'unknown'
  );
});

test('every non-provider recovery category has a deterministic code mapping', () => {
  const cases = [
    ['PRE_TURN_FAILURE', 'deterministic_pre_dispatch'],
    ['IMAGEGEN_INVOCATION_TURN_UNCERTAIN', 'turn_start_uncertain'],
    ['TURN_ID_PERSIST_FAILED', 'turn_start_uncertain'],
    ['IMAGEGEN_RUNTIME_CHANGED_BEFORE_PUBLICATION', 'authority_not_ready'],
    ['PROJECT_INTEGRITY_GATE_BUSY', 'authority_not_ready'],
    ['IMAGEGEN_RECEIPT_WRITE_FAILED', 'local_environment_or_persistence'],
    ['PNG_SHA256_MISMATCH', 'integrity_conflict'],
    ['SOURCE_FINGERPRINT_CHANGED', 'integrity_conflict'],
    ['MANAGED_THREAD_STEERED', 'user_intervention'],
    ['UNCLASSIFIED_FAILURE', 'unknown']
  ];
  for (const [code, expected] of cases) {
    assert.equal(classifyRecoveryError(recoveryError(code)).category, expected, code);
  }
});

test('a confirmed monotonic runtime change is an integrity mismatch, while gate busy remains retryable', () => {
  assert.equal(classifyRecoveryError(Object.assign(
    new Error('managed runtime changed'),
    {
      code: 'IMAGEGEN_RUNTIME_CHANGED_BEFORE_PUBLICATION',
      reasonCode: 'RUNTIME_GENERATION_MISMATCH'
    }
  )).category, 'integrity_conflict');
  assert.equal(
    classifyRecoveryError(recoveryError('PROJECT_INTEGRITY_GATE_BUSY')).category,
    'authority_not_ready'
  );
});

test('malformed, accessor, symbol, cyclic cause, and primitive errors fail closed as unknown', () => {
  let getterCalls = 0;
  const accessor = new Error('do not execute getter');
  Object.defineProperty(accessor, 'code', {
    enumerable: true,
    get() {
      getterCalls += 1;
      return 'EPERM';
    }
  });
  accessor.status = 429;
  const symbolic = recoveryError('EPERM');
  symbolic[Symbol('untrusted')] = true;
  const cyclic = recoveryError('EPERM');
  cyclic.cause = cyclic;

  for (const value of [accessor, symbolic, cyclic, 'EPERM', null]) {
    const classified = classifyRecoveryError(value);
    assert.deepEqual(classified, {
      category: 'unknown',
      code: null,
      status: null,
      message: 'Recovery error classified as unknown'
    });
    assert.equal(Object.isFrozen(classified), true);
  }
  assert.equal(getterCalls, 0);
});

test('classification normalizer rejects accessor fields without executing them', () => {
  let getterCalls = 0;
  const candidate = {
    category: 'unknown',
    code: null,
    status: null,
    message: 'safe'
  };
  Object.defineProperty(candidate, 'category', {
    enumerable: true,
    get() {
      getterCalls += 1;
      return 'unknown';
    }
  });
  assert.throws(
    () => normalizeRecoveryErrorClassification(candidate),
    /exact enumerable data fields/u
  );
  assert.equal(getterCalls, 0);
});
