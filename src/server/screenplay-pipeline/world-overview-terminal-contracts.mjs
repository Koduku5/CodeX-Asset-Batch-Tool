import { fail } from './contracts.mjs';
import { jsonSha256 } from './episode-candidate-schema.mjs';
import { exactKeys } from './first-merge-contracts.mjs';
import { SHA256_PATTERN, UUID_PATTERN } from './immutable-json-store-support.mjs';
import { worldIdentifierIsValid } from './world-overview-contracts.mjs';

const INVOCATION_KEYS = ['threadId', 'threadMode', 'turnId'];
const SEAL_REFERENCE_KEYS = ['sealHash', 'sealId'];
const TERMINAL_KEYS = [
  'attempt', 'errorCode', 'invocation', 'kind', 'model', 'operationId',
  'sourceFingerprint', 'sourceSeal', 'status', 'terminalHash', 'version'
];

const terminalPayload = (value) => ({
  version: value.version,
  kind: value.kind,
  operationId: value.operationId,
  sourceFingerprint: value.sourceFingerprint,
  sourceSeal: value.sourceSeal,
  model: value.model,
  attempt: value.attempt,
  status: value.status,
  errorCode: value.errorCode,
  invocation: value.invocation
});

export const validateWorldTerminal = (value) => {
  if (!exactKeys(value, TERMINAL_KEYS)
    || value.version !== 1 || value.kind !== 'screenplay-world-overview-terminal'
    || !worldIdentifierIsValid(value.operationId)
    || !SHA256_PATTERN.test(value.sourceFingerprint ?? '')
    || !exactKeys(value.sourceSeal, SEAL_REFERENCE_KEYS)
    || !UUID_PATTERN.test(value.sourceSeal.sealId ?? '')
    || !SHA256_PATTERN.test(value.sourceSeal.sealHash ?? '')
    || typeof value.model !== 'string' || !value.model
    || !Number.isInteger(value.attempt) || value.attempt < 1 || value.attempt > 6
    || !['completed', 'failed', 'blocked', 'cancelled', 'incomplete'].includes(value.status)
    || !worldIdentifierIsValid(value.errorCode)
    || (value.invocation === null ? value.status !== 'failed' : !exactKeys(value.invocation, INVOCATION_KEYS)
    || !worldIdentifierIsValid(value.invocation.threadId)
    || !worldIdentifierIsValid(value.invocation.turnId)
    || value.invocation.threadMode !== 'new_thread')
    || !SHA256_PATTERN.test(value.terminalHash ?? '')
    || value.terminalHash !== jsonSha256(terminalPayload(value))) {
    fail('WORLD_OVERVIEW_STATE_INVALID', '世界观可信终态 receipt 无效');
  }
  return structuredClone(value);
};

export const createWorldTerminal = (request) => {
  const payload = {
    version: 1,
    kind: 'screenplay-world-overview-terminal',
    operationId: request.operationId,
    sourceFingerprint: request.sourceFingerprint,
    sourceSeal: request.sourceSeal,
    model: request.model,
    attempt: request.attempt,
    status: request.status,
    errorCode: request.errorCode,
    invocation: request.invocation
  };
  return validateWorldTerminal({ ...payload, terminalHash: jsonSha256(payload) });
};
