import { makeFrozenCandidateFingerprint } from '../../../engine/scripts/lib/image_queue_candidate_snapshot.mjs';

const MAX_CANDIDATES = 50_000;
const MAX_GENERATION_LIMIT = 100_000;
const MAX_ANALYSIS_CONCURRENCY = 12;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const KEY_PATTERN = /^[^\\/\u0000-\u001f\u007f]{1,200}$/u;
const COMPLETION_POLICIES = new Set(['incremental', 'rebuild']);
const INTEGRITY_STATES = new Set(['clear', 'integrity_blocked']);
const DESIRED_STATES = new Set(['running', 'paused', 'cancelled']);
const SCOPE_VERSIONS = new Set([1, 2]);
const WINDOW_RESULTS = new Set([
  'classification_failed',
  'generation_succeeded',
  'generation_failed',
  'integrity_blocked',
  'quarantined',
  'protected_recovery',
  'cancelled'
]);

const INPUT_KEYS = Object.freeze([
  'scopeVersion',
  'batchConfirmedAt',
  'completionPolicy',
  'generationLimit',
  'analysisConcurrency',
  'cursor',
  'candidates',
  'previousWindow'
]);
const CANDIDATE_KEYS = Object.freeze([
  'key',
  'assetFingerprint',
  'assetInputFingerprint',
  'hasValidCurrentImage',
  'integrityState'
]);
const PREVIOUS_WINDOW_KEYS = Object.freeze([
  'scope',
  'startCursor',
  'desiredState',
  'targetSuccessCount',
  'successfulCount',
  'items'
]);
const PERSISTED_SCOPE_KEYS = Object.freeze([
  'version',
  'batchConfirmedAt',
  'itemKeys',
  'hasMore',
  'cursor',
  'candidateFingerprint'
]);
const WINDOW_ITEM_KEYS = Object.freeze([
  'key',
  'result'
]);

export class LazyClassificationScopeError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'LazyClassificationScopeError';
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new LazyClassificationScopeError(code, message);
};

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, keys) => isObject(value)
  && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
const validTimestamp = (value) => typeof value === 'string'
  && value.length <= 64
  && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString() === value;

const validateAnalysisConcurrency = (value) => {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_ANALYSIS_CONCURRENCY) {
    fail('INVALID_LAZY_SCOPE_INPUT', 'analysisConcurrency must be an integer from 1 through 12');
  }
  return value;
};

export const classificationWindowSize = (analysisConcurrency) => (
  Math.min(32, Math.max(16, validateAnalysisConcurrency(analysisConcurrency) * 4))
);

const normalizeCandidates = (candidates) => {
  if (!Array.isArray(candidates) || candidates.length > MAX_CANDIDATES) {
    fail('INVALID_LAZY_SCOPE_INPUT', 'candidates must be an array of no more than 50000 items');
  }
  const keys = new Set();
  return candidates.map((candidate) => {
    if (!exactKeys(candidate, CANDIDATE_KEYS)
      || typeof candidate.key !== 'string'
      || !KEY_PATTERN.test(candidate.key)
      || keys.has(candidate.key)
      || !SHA256_PATTERN.test(candidate.assetFingerprint)
      || !SHA256_PATTERN.test(candidate.assetInputFingerprint)
      || typeof candidate.hasValidCurrentImage !== 'boolean'
      || !INTEGRITY_STATES.has(candidate.integrityState)) {
      fail('INVALID_LAZY_SCOPE_INPUT', 'classification candidate identity or eligibility is invalid');
    }
    keys.add(candidate.key);
    return Object.freeze({
      key: candidate.key,
      assetFingerprint: candidate.assetFingerprint,
      assetInputFingerprint: candidate.assetInputFingerprint,
      hasValidCurrentImage: candidate.hasValidCurrentImage,
      integrityState: candidate.integrityState
    });
  });
};

const normalizePersistedScope = (scope) => {
  if (!exactKeys(scope, PERSISTED_SCOPE_KEYS)
    || !SCOPE_VERSIONS.has(scope.version)
    || !validTimestamp(scope.batchConfirmedAt)
    || !Array.isArray(scope.itemKeys)
    || scope.itemKeys.length === 0
    || scope.itemKeys.length > MAX_CANDIDATES
    || typeof scope.hasMore !== 'boolean'
    || !Number.isSafeInteger(scope.cursor)
    || scope.cursor < 1
    || !SHA256_PATTERN.test(scope.candidateFingerprint)) {
    fail('INVALID_LAZY_SCOPE_INPUT', 'previousWindow.scope is invalid');
  }
  const keys = new Set();
  const itemKeys = scope.itemKeys.map((key) => {
    if (typeof key !== 'string' || !KEY_PATTERN.test(key) || keys.has(key)) {
      fail('INVALID_LAZY_SCOPE_INPUT', 'previousWindow.scope itemKeys are invalid');
    }
    keys.add(key);
    return key;
  });
  return Object.freeze({ ...scope, itemKeys: Object.freeze(itemKeys) });
};

const normalizePreviousWindow = (previousWindow) => {
  if (previousWindow === null) return null;
  if (!exactKeys(previousWindow, PREVIOUS_WINDOW_KEYS)
    || !Number.isSafeInteger(previousWindow.startCursor)
    || previousWindow.startCursor < 0
    || !DESIRED_STATES.has(previousWindow.desiredState)
    || !(previousWindow.targetSuccessCount === null
      || (Number.isSafeInteger(previousWindow.targetSuccessCount)
        && previousWindow.targetSuccessCount >= 1
        && previousWindow.targetSuccessCount <= MAX_GENERATION_LIMIT))
    || !Number.isSafeInteger(previousWindow.successfulCount)
    || previousWindow.successfulCount < 0
    || (previousWindow.targetSuccessCount !== null
      && previousWindow.successfulCount > previousWindow.targetSuccessCount)
    || !Array.isArray(previousWindow.items)
    || previousWindow.items.length === 0
    || previousWindow.items.length > MAX_CANDIDATES) {
    fail('INVALID_LAZY_SCOPE_INPUT', 'previousWindow is invalid');
  }
  const keys = new Set();
  const items = previousWindow.items.map((item) => {
    if (!exactKeys(item, WINDOW_ITEM_KEYS)
      || typeof item.key !== 'string'
      || !KEY_PATTERN.test(item.key)
      || keys.has(item.key)
      || !WINDOW_RESULTS.has(item.result)) {
      fail('INVALID_LAZY_SCOPE_INPUT', 'previousWindow item state is invalid');
    }
    keys.add(item.key);
    return Object.freeze({ ...item });
  });
  const scope = normalizePersistedScope(previousWindow.scope);
  if (previousWindow.startCursor >= scope.cursor
    || scope.itemKeys.length !== items.length
    || scope.itemKeys.some((key, index) => key !== items[index].key)) {
    fail('INVALID_LAZY_SCOPE_INPUT', 'previousWindow items do not match its persisted scope');
  }
  const windowSuccessfulCount = items.filter((item) => item.result === 'generation_succeeded').length;
  if (previousWindow.successfulCount < windowSuccessfulCount
    || (previousWindow.startCursor === 0
      && previousWindow.successfulCount !== windowSuccessfulCount)) {
    fail('INVALID_LAZY_SCOPE_INPUT', 'previousWindow successfulCount is inconsistent with its results');
  }
  return Object.freeze({
    scope,
    startCursor: previousWindow.startCursor,
    desiredState: previousWindow.desiredState,
    targetSuccessCount: previousWindow.targetSuccessCount,
    successfulCount: previousWindow.successfulCount,
    items: Object.freeze(items)
  });
};

export const canExpandLazyClassificationScope = (previousWindow) => {
  const normalized = normalizePreviousWindow(previousWindow);
  return normalized !== null
    && normalized.desiredState === 'running'
    && normalized.scope.hasMore
    && (normalized.targetSuccessCount === null
      || (normalized.successfulCount < normalized.targetSuccessCount
        && normalized.items.every((item) => item.result !== 'protected_recovery')));
};

const incrementalEligible = (candidate) => !candidate.hasValidCurrentImage
  && candidate.integrityState !== 'integrity_blocked';

const candidateCategory = (candidate) => {
  const separator = candidate.key.indexOf(':');
  return separator > 0 ? candidate.key.slice(0, separator) : candidate.key;
};

const scopeIntervalKeys = ({
  candidates,
  startCursor,
  cursor,
  completionPolicy,
  generationLimit
}) => {
  const finitePerSheetLimit = generationLimit > 0 ? generationLimit : null;
  const claimedByCategory = new Map();
  const keys = [];
  for (const candidate of candidates.slice(startCursor, cursor)) {
    if (completionPolicy === 'incremental' && !incrementalEligible(candidate)) continue;
    if (finitePerSheetLimit !== null) {
      const category = candidateCategory(candidate);
      const claimed = claimedByCategory.get(category) ?? 0;
      if (claimed >= finitePerSheetLimit) continue;
      claimedByCategory.set(category, claimed + 1);
    }
    keys.push(candidate.key);
  }
  return keys;
};

const hasEligibleAfter = (candidates, cursor, completionPolicy) => {
  if (completionPolicy === 'rebuild') return cursor < candidates.length;
  return candidates.slice(cursor).some(incrementalEligible);
};

const normalizeInput = (input) => {
  if (!exactKeys(input, INPUT_KEYS)
    || !SCOPE_VERSIONS.has(input.scopeVersion)
    || !validTimestamp(input.batchConfirmedAt)
    || !COMPLETION_POLICIES.has(input.completionPolicy)
    || !Number.isSafeInteger(input.generationLimit)
    || input.generationLimit < 0
    || input.generationLimit > MAX_GENERATION_LIMIT
    || !Number.isSafeInteger(input.cursor)
    || input.cursor < 0) {
    fail('INVALID_LAZY_SCOPE_INPUT', 'lazy classification scope input is invalid');
  }
  const analysisConcurrency = validateAnalysisConcurrency(input.analysisConcurrency);
  const candidates = normalizeCandidates(input.candidates);
  if (input.cursor > candidates.length) {
    fail('INVALID_LAZY_SCOPE_INPUT', 'cursor is outside the candidate snapshot');
  }
  const previousWindow = normalizePreviousWindow(input.previousWindow);
  if ((input.cursor === 0) !== (previousWindow === null)) {
    fail('INVALID_LAZY_SCOPE_INPUT', 'only an expanded scope may carry previousWindow state');
  }
  const expectedTargetSuccessCount = input.generationLimit === 0 ? null : input.generationLimit;
  if (previousWindow !== null
    && previousWindow.targetSuccessCount !== expectedTargetSuccessCount) {
    fail('SCOPE_EXPANSION_IDENTITY_MISMATCH', 'the prior window success target does not match this batch');
  }
  return Object.freeze({
    scopeVersion: input.scopeVersion,
    batchConfirmedAt: input.batchConfirmedAt,
    completionPolicy: input.completionPolicy,
    generationLimit: input.generationLimit,
    analysisConcurrency,
    cursor: input.cursor,
    candidates: Object.freeze(candidates),
    previousWindow
  });
};

export const selectLazyClassificationScope = (input) => {
  const normalized = normalizeInput(input);
  const {
    scopeVersion,
    batchConfirmedAt,
    completionPolicy,
    generationLimit,
    analysisConcurrency,
    candidates,
    previousWindow
  } = normalized;
  let { cursor } = normalized;
  const frozenCandidateFingerprint = makeFrozenCandidateFingerprint(candidates);

  if (previousWindow !== null
    && (previousWindow.scope.version !== scopeVersion
      || previousWindow.scope.batchConfirmedAt !== batchConfirmedAt
      || previousWindow.scope.cursor !== cursor
      || previousWindow.scope.candidateFingerprint !== frozenCandidateFingerprint)) {
    fail('SCOPE_EXPANSION_IDENTITY_MISMATCH', 'the prior window does not belong to this frozen batch scope');
  }
  if (previousWindow !== null) {
    const replayedKeys = scopeIntervalKeys({
      candidates,
      startCursor: previousWindow.startCursor,
      cursor: previousWindow.scope.cursor,
      completionPolicy,
      generationLimit
    });
    if (replayedKeys.length !== previousWindow.scope.itemKeys.length
      || replayedKeys.some((key, index) => key !== previousWindow.scope.itemKeys[index])) {
      fail(
        'SCOPE_EXPANSION_IDENTITY_MISMATCH',
        'the prior window item identities do not match its frozen candidate interval'
      );
    }
  }

  if (cursor > 0 && completionPolicy === 'rebuild' && generationLimit > 0) {
    fail('FIXED_REBUILD_SCOPE', 'a finite rebuild scope cannot expand beyond its fixed targets');
  }
  if (cursor > 0
    && generationLimit > 0
    && previousWindow.successfulCount >= previousWindow.targetSuccessCount) {
    fail('SUCCESS_TARGET_REACHED', 'the finite incremental batch already reached its success target');
  }
  if (cursor > 0 && !canExpandLazyClassificationScope(previousWindow)) {
    fail('SCOPE_EXPANSION_NOT_READY', 'the prior classification window is not safely closed');
  }

  const windowSize = generationLimit === 0
    ? classificationWindowSize(analysisConcurrency)
    : generationLimit;
  const itemKeys = [];
  const claimedByCategory = new Map();
  while (cursor < candidates.length) {
    const candidate = candidates[cursor];
    cursor += 1;
    if (completionPolicy === 'incremental' && !incrementalEligible(candidate)) continue;
    if (generationLimit > 0) {
      const category = candidateCategory(candidate);
      const claimed = claimedByCategory.get(category) ?? 0;
      if (claimed >= windowSize) continue;
      claimedByCategory.set(category, claimed + 1);
    } else if (itemKeys.length >= windowSize) {
      break;
    }
    itemKeys.push(candidate.key);
    if (generationLimit === 0 && itemKeys.length >= windowSize) break;
  }

  const fixedFiniteBatch = generationLimit > 0;
  const hasMore = !fixedFiniteBatch && hasEligibleAfter(candidates, cursor, completionPolicy);
  const frozenKeys = Object.freeze(itemKeys);
  return Object.freeze({
    version: scopeVersion,
    batchConfirmedAt,
    itemKeys: frozenKeys,
    hasMore,
    cursor,
    candidateFingerprint: frozenCandidateFingerprint
  });
};
