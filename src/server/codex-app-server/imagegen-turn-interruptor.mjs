import { normalizeClaimFenceV1 } from '../../../engine/scripts/lib/imagegen-claim-contract.mjs';

export const IMAGEGEN_TURN_INTERRUPT_SUMMARY_VERSION = 1;

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;
const MAX_IDENTIFIER_LENGTH = 512;
const MAX_PROJECT_ROOT_IDENTITY_LENGTH = 1024;
const MAX_REASON_CODE_LENGTH = 256;
const RUNTIME_GENERATION = /^[0-9a-f]{32}$/u;
const INPUT_KEYS = Object.freeze([
  'dispatchId',
  'identity',
  'threadId',
  'turnId'
]);
const INPUT_WITH_REASON_KEYS = Object.freeze([...INPUT_KEYS, 'reasonCode']);

const isPlainRecord = (value) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

const hasExactKeys = (value, expectedKeys) => {
  if (!isPlainRecord(value)) return false;
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.length !== expectedKeys.length
    || ownKeys.some((key) => typeof key !== 'string')) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  return expectedKeys.every((key) => {
    const descriptor = descriptors[key];
    return descriptor?.enumerable === true && Object.hasOwn(descriptor, 'value');
  });
};

const freezeDeep = (value) => {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const entry of Array.isArray(value) ? value : Object.values(value)) freezeDeep(entry);
  return Object.freeze(value);
};

const safeFailureSummary = (error) => freezeDeep({
  name: typeof error?.name === 'string' ? error.name.slice(0, 256) : null,
  code: typeof error?.code === 'string' ? error.code.slice(0, 256) : null,
  message: typeof error?.message === 'string' ? error.message.slice(0, 2048) : String(error),
  outcomeUnknown: error?.outcomeUnknown === true
});

export class ImagegenTurnInterruptorError extends Error {
  constructor(code, message, { cause = null, details = {} } = {}) {
    super(message, cause === null ? undefined : { cause });
    this.name = 'ImagegenTurnInterruptorError';
    this.code = code;
    this.details = freezeDeep(isPlainRecord(details) ? { ...details } : {});
  }
}

const fail = (code, message, options = undefined) => {
  throw new ImagegenTurnInterruptorError(code, message, options);
};

const safeText = (value, label, maximumLength = MAX_IDENTIFIER_LENGTH) => {
  if (typeof value !== 'string' || value.length < 1 || value.length > maximumLength
    || value.trim() !== value || CONTROL_CHARACTERS.test(value)) {
    fail(
      'IMAGEGEN_TURN_INTERRUPT_INPUT_INVALID',
      `${label} must be non-empty, trimmed, control-safe text`,
      { details: { field: label } }
    );
  }
  return value;
};

const normalizeProjectRootIdentity = (value) => safeText(
  value,
  'projectRootIdentity',
  MAX_PROJECT_ROOT_IDENTITY_LENGTH
);

const normalizeInput = (input) => {
  const hasReasonCode = hasExactKeys(input, INPUT_WITH_REASON_KEYS);
  if (!hasReasonCode && !hasExactKeys(input, INPUT_KEYS)) {
    fail(
      'IMAGEGEN_TURN_INTERRUPT_INPUT_INVALID',
      'turn interrupt input must contain exact identity, threadId, turnId, dispatchId '
        + 'and optional reasonCode fields'
    );
  }

  let identity;
  try {
    identity = normalizeClaimFenceV1(input.identity);
  } catch (cause) {
    fail(
      'IMAGEGEN_TURN_INTERRUPT_INPUT_INVALID',
      'turn interrupt identity must be an exact complete ClaimFenceV1',
      {
        cause,
        details: {
          identityErrorCode: typeof cause?.code === 'string' ? cause.code : null
        }
      }
    );
  }

  const threadId = safeText(input.threadId, 'threadId');
  const turnId = safeText(input.turnId, 'turnId');
  const dispatchId = safeText(input.dispatchId, 'dispatchId');
  const reasonCode = hasReasonCode
    ? (input.reasonCode === null
      ? null
      : safeText(input.reasonCode, 'reasonCode', MAX_REASON_CODE_LENGTH))
    : null;

  const collidingField = [
    'projectId',
    'executionId',
    'claimId',
    'nonce'
  ].find((field) => identity[field] === dispatchId)
    ?? (threadId === dispatchId ? 'threadId' : null)
    ?? (turnId === dispatchId ? 'turnId' : null);
  if (collidingField !== null) {
    fail(
      'IMAGEGEN_TURN_INTERRUPT_INPUT_INVALID',
      'dispatchId must be independent from the claim and App Server identities',
      { details: { field: 'dispatchId', collidingField } }
    );
  }

  return freezeDeep({
    identity,
    threadId,
    turnId,
    dispatchId,
    reasonCode,
    reasonCodeSupplied: hasReasonCode
  });
};

const requireInterface = (value, methods, label) => {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')
    || methods.some((method) => typeof value[method] !== 'function')) {
    throw new TypeError(`${label} must implement ${methods.join(', ')}`);
  }
  return value;
};

const isAuthoritativeGateError = (error) => error?.code === 'CLAIM_RETIRED'
  || (typeof error?.code === 'string' && error.code.startsWith('IMAGEGEN_INVOCATION_'));

const receiptOutcomeInput = ({
  receiptIdentity,
  threadId,
  turnId,
  dispatchId,
  outcome,
  reasonCode,
  reasonCodeSupplied
}) => ({
  identity: receiptIdentity,
  threadId,
  turnId,
  dispatchId,
  outcome,
  ...(reasonCodeSupplied ? { reasonCode } : {})
});

const operationDetails = ({
  normalized,
  markerPersisted,
  markerPersistenceUncertain,
  rpcAttempted,
  interruptMayHaveBeenSent,
  intendedOutcome,
  outcomePersistenceUncertain,
  rpcFailure = null,
  persistenceFailure = null
}) => freezeDeep({
  identity: normalized.identity,
  threadId: normalized.threadId,
  turnId: normalized.turnId,
  dispatchId: normalized.dispatchId,
  reasonCode: normalized.reasonCode,
  markerPersisted,
  markerPersistenceUncertain,
  rpcAttempted,
  interruptMayHaveBeenSent,
  intendedOutcome,
  outcomePersistenceUncertain,
  rpcFailure: rpcFailure === null ? null : safeFailureSummary(rpcFailure),
  persistenceFailure: persistenceFailure === null
    ? null
    : safeFailureSummary(persistenceFailure)
});

/**
 * Sends exactly one fenced `turn/interrupt` RPC after its durable dispatch gate.
 *
 * An acknowledged result means only that the App Server RPC resolved and the
 * receipt recorded that observation. It is not evidence that the claim is a
 * no-image result, retired, completed, or eligible for capacity release.
 */
export const createImagegenTurnInterruptor = ({
  manager,
  invocationReceiptStore,
  projectRootIdentity
} = {}) => {
  const fixedManager = requireInterface(
    manager,
    ['withAccountScopedClientAdmission'],
    'Codex App Server manager'
  );
  const fixedReceiptStore = requireInterface(
    invocationReceiptStore,
    ['authorizeTurnInterrupt', 'recordTurnInterruptOutcome'],
    'ImageGen invocation receipt store'
  );
  const fixedProjectRootIdentity = normalizeProjectRootIdentity(projectRootIdentity);
  const withAccountScopedClientAdmission = fixedManager.withAccountScopedClientAdmission.bind(
    fixedManager
  );
  const authorizeTurnInterrupt = fixedReceiptStore.authorizeTurnInterrupt.bind(fixedReceiptStore);
  const recordTurnInterruptOutcome = fixedReceiptStore.recordTurnInterruptOutcome.bind(
    fixedReceiptStore
  );

  const interrupt = async (input) => {
    const normalized = normalizeInput(input);
    const receiptIdentity = freezeDeep({
      projectId: normalized.identity.projectId,
      projectRootIdentity: fixedProjectRootIdentity,
      lane: normalized.identity.lane,
      executionId: normalized.identity.executionId,
      slot: normalized.identity.slot,
      claimId: normalized.identity.claimId,
      nonce: normalized.identity.nonce,
      fenceEpoch: normalized.identity.fenceEpoch,
      runtimeGeneration: normalized.identity.runtimeGeneration
    });
    const gateInput = freezeDeep({
      identity: receiptIdentity,
      threadId: normalized.threadId,
      turnId: normalized.turnId,
      dispatchId: normalized.dispatchId
    });

    return withAccountScopedClientAdmission(async (client, admissionIdentity) => {
      const interruptTurnRpc = requireInterface(
        client,
        ['interruptTurn'],
        'admitted Codex App Server client'
      ).interruptTurn.bind(client);
      if (!isPlainRecord(admissionIdentity)
        || typeof admissionIdentity.runtimeGeneration !== 'string'
        || !RUNTIME_GENERATION.test(admissionIdentity.runtimeGeneration)) {
        fail(
          'IMAGEGEN_TURN_INTERRUPT_RUNTIME_UNPROVEN',
          'account-scoped admission did not prove an exact App Server runtime; RPC was not sent',
          {
            details: operationDetails({
              normalized,
              markerPersisted: false,
              markerPersistenceUncertain: false,
              rpcAttempted: false,
              interruptMayHaveBeenSent: false,
              intendedOutcome: null,
              outcomePersistenceUncertain: false
            })
          }
        );
      }
      if (admissionIdentity.runtimeGeneration !== normalized.identity.runtimeGeneration) {
        fail(
          'IMAGEGEN_TURN_INTERRUPT_RUNTIME_MISMATCH',
          'claim belongs to another App Server runtime; interrupt gate and RPC were not used',
          {
            details: {
              ...operationDetails({
                normalized,
                markerPersisted: false,
                markerPersistenceUncertain: false,
                rpcAttempted: false,
                interruptMayHaveBeenSent: false,
                intendedOutcome: null,
                outcomePersistenceUncertain: false
              }),
              admittedRuntimeGeneration: admissionIdentity.runtimeGeneration
            }
          }
        );
      }

      try {
        await authorizeTurnInterrupt(gateInput);
      } catch (cause) {
        // Receipt identity, stale-fence, and existing-marker failures are already
        // authoritative typed decisions. In particular, reconciliation-required
        // must reach the coordinator unchanged and must never dispatch an RPC.
        if (isAuthoritativeGateError(cause)) throw cause;
        fail(
          'IMAGEGEN_TURN_INTERRUPT_GATE_PERSIST_FAILED',
          'turn/interrupt dispatch gate could not be durably authorized; RPC was not sent',
          {
            cause,
            details: operationDetails({
              normalized,
              markerPersisted: null,
              markerPersistenceUncertain: true,
              rpcAttempted: false,
              interruptMayHaveBeenSent: false,
              intendedOutcome: null,
              outcomePersistenceUncertain: false,
              persistenceFailure: cause
            })
          }
        );
      }

      let rpcFailure = null;
      try {
        await interruptTurnRpc(normalized.threadId, normalized.turnId);
      } catch (cause) {
        rpcFailure = cause;
      }

      const intendedOutcome = rpcFailure === null ? 'acknowledged' : 'uncertain';
      try {
        await recordTurnInterruptOutcome(receiptOutcomeInput({
          receiptIdentity,
          threadId: normalized.threadId,
          turnId: normalized.turnId,
          dispatchId: normalized.dispatchId,
          outcome: intendedOutcome,
          reasonCode: normalized.reasonCode,
          reasonCodeSupplied: normalized.reasonCodeSupplied
        }));
      } catch (cause) {
        fail(
          'IMAGEGEN_TURN_INTERRUPT_OUTCOME_PERSIST_FAILED',
          'turn/interrupt may already have been sent, but its outcome could not be durably proven',
          {
            cause,
            details: operationDetails({
              normalized,
              markerPersisted: true,
              markerPersistenceUncertain: false,
              rpcAttempted: true,
              interruptMayHaveBeenSent: true,
              intendedOutcome,
              outcomePersistenceUncertain: true,
              rpcFailure,
              persistenceFailure: cause
            })
          }
        );
      }

      if (rpcFailure !== null) {
        fail(
          'IMAGEGEN_TURN_INTERRUPT_UNCERTAIN',
          'turn/interrupt RPC failed after its durable dispatch gate; it must not be resent',
          {
            cause: rpcFailure,
            details: operationDetails({
              normalized,
              markerPersisted: true,
              markerPersistenceUncertain: false,
              rpcAttempted: true,
              interruptMayHaveBeenSent: true,
              intendedOutcome: 'uncertain',
              outcomePersistenceUncertain: false,
              rpcFailure
            })
          }
        );
      }

      return freezeDeep({
        version: IMAGEGEN_TURN_INTERRUPT_SUMMARY_VERSION,
        identity: normalized.identity,
        threadId: normalized.threadId,
        turnId: normalized.turnId,
        dispatchId: normalized.dispatchId,
        reasonCode: normalized.reasonCode,
        outcome: 'acknowledged'
      });
    });
  };

  return Object.freeze({ interrupt });
};
