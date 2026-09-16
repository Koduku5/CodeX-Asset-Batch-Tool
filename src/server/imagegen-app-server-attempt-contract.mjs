import { createHash } from 'node:crypto';

import { normalizeClaimFenceV1 } from '../../engine/scripts/lib/imagegen-claim-contract.mjs';
import {
  IMAGEGEN_PROJECT_CLAIM_IDENTITY_FIELDS
} from './imagegen-project-claim-identity.mjs';
import { ManagedCodexThreadLifecycleError } from './managed-codex-thread-lifecycle.mjs';

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;
const MAX_IDENTIFIER_LENGTH = 512;
const MAX_INPUT_TEXT_BYTES = 1024 * 1024;
const CLAIM_IDENTITY_FIELD_SET = new Set(IMAGEGEN_PROJECT_CLAIM_IDENTITY_FIELDS);
const OFFICIAL_USAGE_LIMIT_FAILURE_FIELDS = new Set(['type', 'limitId', 'resetsAt']);
const VERIFIED_TERMINAL_TURN_STATUSES = new Set(['completed', 'interrupted', 'failed']);
const TRUSTED_TERMINAL_OUTCOMES = new WeakMap();

export const isRecord = (value) => value !== null
  && typeof value === 'object'
  && !Array.isArray(value);

export const hasExactKeys = (value, keys) => isRecord(value)
  && Reflect.ownKeys(value).length === keys.size
  && Reflect.ownKeys(value).every((key) => typeof key === 'string' && keys.has(key));

export const freezeDeep = (value) => {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const entry of Array.isArray(value) ? value : Object.values(value)) freezeDeep(entry);
  return Object.freeze(value);
};

export const frozenClone = (value, label) => {
  try {
    return freezeDeep(structuredClone(value));
  } catch (cause) {
    throw new TypeError(`${label} must be structured-cloneable`, { cause });
  }
};

export const requiredId = (value, label) => {
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_IDENTIFIER_LENGTH
    || value.trim() !== value || CONTROL_CHARACTERS.test(value)) {
    throw new TypeError(`${label} must be a bounded, trimmed, control-safe string`);
  }
  return value;
};

export const normalizeClaimIdentity = (value) => {
  if (!hasExactKeys(value, CLAIM_IDENTITY_FIELD_SET)) {
    throw new TypeError(
      `claimIdentity must contain exactly: ${IMAGEGEN_PROJECT_CLAIM_IDENTITY_FIELDS.join(', ')}`
    );
  }
  const fence = normalizeClaimFenceV1(Object.fromEntries(
    IMAGEGEN_PROJECT_CLAIM_IDENTITY_FIELDS
      .filter((field) => field !== 'projectRootIdentity')
      .map((field) => [field, value[field]])
  ));
  return freezeDeep({
    ...fence,
    projectRootIdentity: requiredId(value.projectRootIdentity, 'projectRootIdentity')
  });
};

const sameClaimIdentity = (left, right) => IMAGEGEN_PROJECT_CLAIM_IDENTITY_FIELDS.every(
  (field) => left[field] === right[field]
);

export const assertAttemptIdentity = (expected, observed) => {
  const normalized = normalizeClaimIdentity(observed);
  if (!sameClaimIdentity(expected, normalized)) {
    const error = new ImagegenAppServerAttemptError(
      'CLAIM_RETIRED',
      'App Server attempt callback carried a retired claim fence'
    );
    error.protectedRecovery = true;
    throw error;
  }
  return normalized;
};

export const requireThreadPinAdapter = (pinAdapter) => {
  if (!isRecord(pinAdapter) || typeof pinAdapter.supported !== 'boolean'
    || (pinAdapter.supported === true && typeof pinAdapter.setPinned !== 'function')) {
    throw new ManagedCodexThreadLifecycleError(
      'CODEX_THREAD_PIN_ADAPTER_INVALID',
      '生产 ImageGen App Server attempt 的线程置顶适配器合同无效'
    );
  }
  return pinAdapter;
};

export const requireClient = (client) => {
  const methods = [
    'startThread',
    'setThreadName',
    'startTurn',
    'archiveThread',
    'unarchiveThread',
    'listThreads',
    'subscribeNotifications',
    'readThread'
  ];
  if (!isRecord(client) || methods.some((method) => typeof client[method] !== 'function')) {
    throw new TypeError(`client must implement ${methods.join(', ')}`);
  }
  return client;
};

export const requireReceiptStore = (receiptStore) => {
  const methods = [
    'registerInvocation',
    'authorizeTurnStart',
    'protectUncertainTurnStart',
    'bindTurn',
    'bindImageStarted',
    'recordImageCompleted',
    'readSnapshot'
  ];
  if (!isRecord(receiptStore)
    || methods.some((method) => typeof receiptStore[method] !== 'function')) {
    throw new TypeError(`receiptStore must implement ${methods.join(', ')}`);
  }
  return receiptStore;
};

// This is the internal task payload. Deliver it as developer instructions,
// never as a visible user message, while retaining exact one-call validation.
export const requireManagedTextInput = (input) => {
  if (!Array.isArray(input) || input.length !== 1 || !isRecord(input[0])
    || !hasExactKeys(input[0], new Set(['type', 'text']))
    || input[0].type !== 'text' || typeof input[0].text !== 'string'
    || input[0].text.length === 0
    || Buffer.byteLength(input[0].text, 'utf8') > MAX_INPUT_TEXT_BYTES) {
    throw new TypeError('input must be one explicit bounded text input');
  }
  const text = input[0].text;
  if (!/(?:image_gen__imagegen|image_gen\.imagegen)/u.test(text)
    || !/(?:只[^\n]{0,80}一次|不要调用第二次|only[^\n]{0,80}once)/iu.test(text)) {
    throw new TypeError(
      'Internal ImageGen instructions must contain the frozen exact script/prompt and one-call instruction'
    );
  }
  return frozenClone(input, 'input');
};

export const requirePositiveInteger = (value, label, maximum) => {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new TypeError(`${label} must be an integer from 1 through ${maximum}`);
  }
  return value;
};

export const requireNonNegativeInteger = (value, label, maximum) => {
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) {
    throw new TypeError(`${label} must be an integer from 0 through ${maximum}`);
  }
  return value;
};

export const annotateError = (error, values) => {
  let target = error;
  if (target === null || (typeof target !== 'object' && typeof target !== 'function')) {
    target = new ImagegenAppServerAttemptError(
      'IMAGEGEN_APP_SERVER_ATTEMPT_FAILED',
      String(error)
    );
  }
  for (const [key, value] of Object.entries(values)) {
    try {
      target[key] = value;
    } catch {
      const replacement = new ImagegenAppServerAttemptError(
        typeof target?.code === 'string' ? target.code : 'IMAGEGEN_APP_SERVER_ATTEMPT_FAILED',
        typeof target?.message === 'string' ? target.message : String(target),
        { cause: target }
      );
      Object.assign(replacement, values);
      target = replacement;
      break;
    }
  }
  return target;
};

export const dispatchIdFor = (identity) => `turn-start-${createHash('sha256')
  .update(JSON.stringify(
    IMAGEGEN_PROJECT_CLAIM_IDENTITY_FIELDS.map((field) => identity[field])
  ), 'utf8')
  .digest('hex')}`;

export class ImagegenAppServerAttemptError extends Error {
  constructor(code, message, { cause = null, details = {} } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ImagegenAppServerAttemptError';
    this.code = code;
    this.details = freezeDeep({ ...(isRecord(details) ? details : {}) });
  }
}

export const readTrustedImagegenTerminalOutcome = (error) => {
  if ((typeof error !== 'object' || error === null) && typeof error !== 'function') {
    return null;
  }
  return TRUSTED_TERMINAL_OUTCOMES.get(error) ?? null;
};

export const officialTerminalFailureError = ({ evidence, claimIdentity, expectedIdentity }) => {
  const snapshots = evidence?.snapshots;
  const exactIdentity = isRecord(evidence)
    && isRecord(expectedIdentity)
    && evidence.threadId === expectedIdentity.threadId
    && evidence.turnId === expectedIdentity.turnId
    && evidence.itemId === expectedIdentity.itemId
    && evidence.threadId === snapshots?.threadId
    && evidence.turnId === snapshots?.turnId
    && evidence.itemId === snapshots?.itemId
    && typeof evidence.threadId === 'string'
    && typeof evidence.turnId === 'string'
    && typeof evidence.itemId === 'string';
  const terminalSnapshotVerified = isRecord(snapshots)
    && (snapshots.turnCompletedVerified === true || snapshots.threadReadVerified === true)
    && VERIFIED_TERMINAL_TURN_STATUSES.has(snapshots.turnStatus);
  if (!exactIdentity || !terminalSnapshotVerified) {
    return new ImagegenAppServerAttemptError(
      'CODEX_IMAGEGEN_OFFICIAL_TERMINAL_UNPROVEN',
      'ImageGen terminal failure lacks one cross-verified exact official snapshot'
    );
  }

  const failure = evidence.failure;
  const exactUsageLimitFailure = evidence.status === 'failed'
    && evidence.savedPath === null
    && hasExactKeys(failure, OFFICIAL_USAGE_LIMIT_FAILURE_FIELDS)
    && failure.type === 'usageLimitExceeded'
    && typeof failure.limitId === 'string'
    && failure.limitId.length > 0
    && (failure.resetsAt === null
      || (Number.isSafeInteger(failure.resetsAt) && failure.resetsAt >= 0));
  if (!exactUsageLimitFailure) {
    return new ImagegenAppServerAttemptError(
      'CODEX_IMAGEGEN_OFFICIAL_TERMINAL_UNCLASSIFIED',
      'ImageGen reached a cross-verified terminal state without the audited usage-limit failure contract'
    );
  }

  const officialFailure = freezeDeep({
    type: 'usageLimitExceeded',
    limitId: failure.limitId,
    ...(failure.resetsAt === null ? {} : { resetsAt: failure.resetsAt })
  });
  const trusted = freezeDeep({
    outcome: 'provider_rate_limit',
    officialFailure,
    threadId: evidence.threadId,
    turnId: evidence.turnId,
    itemId: evidence.itemId
  });
  const error = new ImagegenAppServerAttemptError(
    'CODEX_IMAGEGEN_PROVIDER_USAGE_LIMIT',
    'Codex App Server reported a cross-verified ImageGen usage limit',
    {
      details: {
        claimIdentity: frozenClone(claimIdentity, 'claimIdentity'),
        ...trusted
      }
    }
  );
  Object.assign(error, {
    trustedTerminalOutcome: trusted.outcome,
    officialFailure,
    threadId: trusted.threadId,
    turnId: trusted.turnId,
    itemId: trusted.itemId,
    outcomeUnknown: false
  });
  TRUSTED_TERMINAL_OUTCOMES.set(error, trusted);
  return error;
};
