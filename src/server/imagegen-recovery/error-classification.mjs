import { QUARANTINE_REASON_CODES } from '../builtin-generation/quarantined-result-contract.mjs';

export const RECOVERY_ERROR_CATEGORIES = Object.freeze([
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

export const RECOVERY_ERROR_CLASSIFICATION_FIELDS = Object.freeze([
  'category',
  'code',
  'status',
  'message'
]);

const CATEGORY_SET = new Set(RECOVERY_ERROR_CATEGORIES);
const CLASSIFICATION_FIELD_SET = new Set(RECOVERY_ERROR_CLASSIFICATION_FIELDS);
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;
const LOCAL_ERROR_CODES = new Set([
  'EACCES',
  'EBUSY',
  'EDQUOT',
  'EIO',
  'EMFILE',
  'ENFILE',
  'ENOSPC',
  'EPERM',
  'EROFS',
  'ETXTBSY'
]);
const USER_INTERVENTION_CODES = new Set([
  'USER_INTERVENTION',
  'USER_CANCELLED',
  'USER_CANCELED',
  'USER_PAUSED',
  'USER_MESSAGE',
  'MANAGED_THREAD_STEERED',
  'THREAD_STEERED',
  'THREAD_ARCHIVED_BY_USER',
  'CODEX_INTERRUPTED'
]);
const INTEGRITY_ERROR_CODES = new Set([
  ...QUARANTINE_REASON_CODES.filter((code) => !USER_INTERVENTION_CODES.has(code)),
  'IMAGEGEN_RECOVERY_INTEGRITY_CONFLICT',
  'RECOVERY_FENCE_MISMATCH'
]);
const AUTHORITY_NOT_READY_CODES = new Set([
  'IMAGEGEN_RUNTIME_CHANGED_BEFORE_PUBLICATION',
  'PROJECT_INTEGRITY_GATE_BUSY'
]);
const MAX_CAUSE_DEPTH = 8;

const isSupportedRecord = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null
      || value instanceof Error;
  } catch {
    return false;
  }
};

const safeString = (value, maximumLength) => typeof value === 'string'
  && value.length > 0
  && value.length <= maximumLength
  && value.trim() === value
  && !CONTROL_CHARACTERS.test(value);

const fallbackMessage = (category) => `Recovery error classified as ${category}`;

const normalizeMessage = (value, category) => {
  if (!safeString(value, 1_000)) return fallbackMessage(category);
  return value;
};

const inspectErrorRecord = (value) => {
  if (!isSupportedRecord(value)) return Object.freeze({ malformed: true });
  let keys;
  let descriptors;
  try {
    keys = Reflect.ownKeys(value);
    descriptors = Object.getOwnPropertyDescriptors(value);
  } catch {
    return Object.freeze({ malformed: true });
  }
  if (keys.some((key) => typeof key === 'symbol')) {
    return Object.freeze({ malformed: true });
  }
  const relevant = [
    'cause',
    'code',
    'httpStatus',
    'message',
    'providerTerminal',
    'reasonCode',
    'status',
    'statusCode'
  ];
  if (relevant.some((key) => Object.hasOwn(descriptors, key)
    && !Object.hasOwn(descriptors[key], 'value'))) {
    return Object.freeze({ malformed: true });
  }
  const code = descriptors.code?.value;
  const reasonCode = descriptors.reasonCode?.value;
  const statuses = ['status', 'statusCode', 'httpStatus']
    .filter((key) => descriptors[key] !== undefined)
    .map((key) => descriptors[key].value);
  if (new Set(statuses).size > 1) return Object.freeze({ malformed: true });
  if ((code !== undefined && code !== null && !safeString(code, 256))
    || (reasonCode !== undefined && reasonCode !== null
      && !safeString(reasonCode, 256))
    || statuses.some((status) => status !== null && canonicalStatus(status) === null)
    || (descriptors.message !== undefined
      && !safeString(descriptors.message.value, 1_000))
    || (descriptors.providerTerminal !== undefined
      && typeof descriptors.providerTerminal.value !== 'boolean')) {
    return Object.freeze({ malformed: true });
  }
  return Object.freeze({
    malformed: false,
    cause: descriptors.cause?.value,
    code: code ?? null,
    reasonCode: reasonCode ?? null,
    status: statuses[0] ?? null,
    message: descriptors.message?.value ?? null,
    providerTerminal: descriptors.providerTerminal?.value ?? false
  });
};

const collectObservations = (error) => {
  const observations = [];
  const seen = new Set();
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current !== undefined
    && current !== null; depth += 1) {
    if ((typeof current === 'object' || typeof current === 'function')
      && seen.has(current)) {
      return Object.freeze({ malformed: true, observations: Object.freeze(observations) });
    }
    if (typeof current === 'object' || typeof current === 'function') seen.add(current);
    const observed = inspectErrorRecord(current);
    if (observed.malformed) {
      return Object.freeze({ malformed: true, observations: Object.freeze(observations) });
    }
    observations.push(observed);
    current = observed.cause;
  }
  if (current !== undefined && current !== null) {
    return Object.freeze({ malformed: true, observations: Object.freeze(observations) });
  }
  return Object.freeze({ malformed: false, observations: Object.freeze(observations) });
};

const canonicalCode = (value) => safeString(value, 256) ? value : null;

const canonicalStatus = (value) => Number.isSafeInteger(value)
  && value >= 100 && value <= 599
  ? value
  : null;

const comparableCode = (value) => canonicalCode(value)?.toUpperCase()
  .replace(/[^A-Z0-9]+/gu, '_') ?? '';

const codeMatches = (code, patterns) => patterns.some((pattern) => pattern.test(code));

const observationCodes = (observation) => [
  comparableCode(observation.reasonCode),
  comparableCode(observation.code)
].filter(Boolean);

const allCodes = (observations) => observations.flatMap(observationCodes);

const providerStatusEvidence = (observation) => canonicalStatus(observation.status) === 429
  && (observation.providerTerminal === true || observationCodes(observation).some((code) => (
    /^(?:CODEX_)?IMAGEGEN_PROVIDER_/u.test(code)
    || /^PROVIDER_(?:ERROR|HTTP|RATE_LIMIT|RESPONSE)(?:_|$)/u.test(code)
  )));

const categoryFor = (observations) => {
  const codes = allCodes(observations);
  const reasonCodes = observations.map(({ reasonCode }) => comparableCode(reasonCode));
  if (reasonCodes.some((code) => USER_INTERVENTION_CODES.has(code))) {
    return 'user_intervention';
  }
  if (codes.some((code) => INTEGRITY_ERROR_CODES.has(code))) {
    return 'integrity_conflict';
  }
  if (codes.some((code) => USER_INTERVENTION_CODES.has(code))) {
    return 'user_intervention';
  }
  if (codes.some((code) => AUTHORITY_NOT_READY_CODES.has(code))) {
    return 'authority_not_ready';
  }
  if (codes.some((code) => LOCAL_ERROR_CODES.has(code))) {
    return 'local_environment_or_persistence';
  }
  if (codes.some((code) => codeMatches(code, [
    /(?:^|_)TURN_START_UNCERTAIN(?:_|$)/u,
    /(?:^|_)TURN_UNCERTAIN(?:_|$)/u,
    /(?:^|_)TURN_ID_PERSIST_FAILED(?:_|$)/u,
    /(?:^|_)TURN_OUTCOME_UNCERTAIN(?:_|$)/u,
    /(?:^|_)TURN_INTERRUPT_UNCERTAIN(?:_|$)/u
  ]))) {
    return 'turn_start_uncertain';
  }
  if (codes.some((code) => codeMatches(code, [
    /(?:^|_)ATOMIC_WRITE(?:_|$)/u,
    /(?:^|_)JOURNAL_WRITE(?:_|$)/u,
    /(?:^|_)PERSIST(?:ENCE)?(?:_|$)/u,
    /(?:^|_)RECEIPT_WRITE(?:_|$)/u,
    /(?:^|_)STORAGE_WRITE(?:_|$)/u
  ]))) {
    return 'local_environment_or_persistence';
  }
  if (observations.some(providerStatusEvidence)
    || codes.some((code) => codeMatches(code, [
      /(?:^|_)RATE_LIMIT(?:ED)?(?:_|$)/u,
      /(?:^|_)TOO_MANY_REQUESTS(?:_|$)/u,
      /(?:^|_)PROVIDER_USAGE_LIMIT(?:_|$)/u,
      /(?:^|_)QUOTA_EXCEEDED(?:_|$)/u
    ]))) {
    return 'provider_rate_limited';
  }
  if (observations.some(({ providerTerminal }) => providerTerminal === true)
    || codes.some((code) => codeMatches(code, [
      /(?:^|_)PROVIDER_TERMINAL(?:_|$)/u,
      /(?:^|_)PROVIDER_(?:FAILED|REJECTED|CANCELLED|CANCELED)(?:_|$)/u,
      /(?:^|_)IMAGEGEN_(?:FAILED|TERMINAL)(?:_|$)/u,
      /(?:^|_)CONTENT_POLICY(?:_|$)/u,
      /(?:^|_)TURN_FAILED(?:_|$)/u
    ]))) {
    return 'provider_terminal';
  }
  if (codes.some((code) => codeMatches(code, [
    /(?:^|_)DETERMINISTIC_PRE_DISPATCH(?:_|$)/u,
    /(?:^|_)PRE_DISPATCH(?:_|$)/u,
    /(?:^|_)PRE_TURN_FAILURE(?:_|$)/u,
    /(?:^|_)INVALID_(?:ARGUMENT|REQUEST|PROMPT|REFERENCE)(?:_|$)/u,
    /(?:^|_)ERR_INVALID_ARG_TYPE(?:_|$)/u,
    /(?:^|_)NOT_CONFIGURED(?:_|$)/u,
    /(?:^|_)PROJECT_NOT_FOUND(?:_|$)/u,
    /(?:^|_)QUEUE_EMPTY(?:_|$)/u,
    /(?:^|_)UNSUPPORTED(?:_|$)/u
  ]))) {
    return 'deterministic_pre_dispatch';
  }
  return 'unknown';
};

const exactClassificationRecord = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  let prototype;
  let keys;
  let descriptors;
  try {
    prototype = Object.getPrototypeOf(value);
    keys = Reflect.ownKeys(value);
    descriptors = Object.getOwnPropertyDescriptors(value);
  } catch {
    return null;
  }
  if (prototype !== Object.prototype && prototype !== null) return null;
  if (keys.length !== RECOVERY_ERROR_CLASSIFICATION_FIELDS.length
    || keys.some((key) => typeof key !== 'string' || !CLASSIFICATION_FIELD_SET.has(key))
    || RECOVERY_ERROR_CLASSIFICATION_FIELDS.some((key) => {
      const descriptor = descriptors[key];
      return descriptor === undefined || !descriptor.enumerable
        || !Object.hasOwn(descriptor, 'value');
    })) {
    return null;
  }
  return descriptors;
};

export const normalizeRecoveryErrorClassification = (value) => {
  const descriptors = exactClassificationRecord(value);
  if (!descriptors) throw new TypeError(
    'Recovery error classification must contain exact enumerable data fields'
  );
  const category = descriptors.category.value;
  const code = descriptors.code.value;
  const status = descriptors.status.value;
  const message = descriptors.message.value;
  if (!CATEGORY_SET.has(category)
    || !(code === null || safeString(code, 256))
    || !(status === null || canonicalStatus(status) === status)
    || !safeString(message, 1_000)) {
    throw new TypeError('Recovery error classification contains invalid values');
  }
  return Object.freeze({ category, code, status, message });
};

export const classifyRecoveryError = (error) => {
  const collected = collectObservations(error);
  if (collected.malformed || collected.observations.length === 0) {
    return normalizeRecoveryErrorClassification({
      category: 'unknown',
      code: null,
      status: null,
      message: fallbackMessage('unknown')
    });
  }
  const category = categoryFor(collected.observations);
  const decisive = collected.observations.find((observation) => (
    categoryFor([observation]) === category
  )) ?? collected.observations[0];
  const decisiveCode = observationCodes(decisive).find((code) => {
    if (category === 'integrity_conflict') return INTEGRITY_ERROR_CODES.has(code);
    if (category === 'user_intervention') return USER_INTERVENTION_CODES.has(code);
    if (category === 'authority_not_ready') return AUTHORITY_NOT_READY_CODES.has(code);
    if (category === 'local_environment_or_persistence') {
      return LOCAL_ERROR_CODES.has(code) || codeMatches(code, [
        /(?:^|_)ATOMIC_WRITE(?:_|$)/u,
        /(?:^|_)JOURNAL_WRITE(?:_|$)/u,
        /(?:^|_)PERSIST(?:ENCE)?(?:_|$)/u,
        /(?:^|_)RECEIPT_WRITE(?:_|$)/u,
        /(?:^|_)STORAGE_WRITE(?:_|$)/u
      ]);
    }
    return true;
  }) ?? (comparableCode(decisive.code) || comparableCode(decisive.reasonCode) || null);
  return normalizeRecoveryErrorClassification({
    category,
    code: canonicalCode(decisiveCode),
    status: canonicalStatus(decisive.status),
    message: normalizeMessage(decisive.message, category)
  });
};
