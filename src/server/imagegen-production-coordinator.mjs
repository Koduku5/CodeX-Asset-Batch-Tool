import { createHash, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { extname, isAbsolute, join, parse, resolve } from 'node:path';

import {
  assertClaimFenceV1,
  normalizeClaimFenceV1
} from '../../engine/scripts/lib/imagegen-claim-contract.mjs';
import { makeImagegenExecScript } from '../../engine/scripts/lib/imagegen-exec-script.mjs';
import { readTrustedImagegenTerminalOutcome } from './imagegen-app-server-attempt.mjs';
import { openImagegenGlobalScheduler } from './imagegen-global-scheduler.mjs';
import { createImagegenInvocationReceiptStore } from './imagegen-invocation-receipt-store.mjs';
import { createImagegenProjectClaimJournal } from './imagegen-project-claim-journal.mjs';

const LANES = Object.freeze([
  'generation',
  'gallery-revision',
  'gallery-derivation'
]);
const LANE_SET = new Set(LANES);
const SHA256 = /^[a-f0-9]{64}$/u;
const RUNTIME_GENERATION = /^[a-f0-9]{32}$/u;
const ACCOUNT_IDENTITY = /^[a-f0-9]{64}$/u;
const CONTROL = /[\u0000-\u001f\u007f]/u;
const MAX_ACTIONS_PER_POLL = 256;
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_EXECUTION_RENEW_INTERVAL_MS = 5 * 60_000;
const JOURNAL_FILENAME = Object.freeze({
  generation: 'imagegen-claims.generation.v1.json',
  'gallery-revision': 'imagegen-claims.gallery-revision.v1.json',
  'gallery-derivation': 'imagegen-claims.gallery-derivation.v1.json'
});

const freezeDeep = (value) => {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const entry of Array.isArray(value) ? value : Object.values(value)) freezeDeep(entry);
  return Object.freeze(value);
};

const frozenClone = (value) => freezeDeep(structuredClone(value));

const isRecord = (value) => value !== null
  && typeof value === 'object'
  && !Array.isArray(value);

const safeText = (value, label, maximum = 512) => {
  if (typeof value !== 'string' || value.length < 1 || value.length > maximum
    || value.trim() !== value || CONTROL.test(value)) {
    throw new TypeError(`${label} must be a bounded, trimmed non-control string`);
  }
  return value;
};

const canonicalDirectory = (value, label) => {
  if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0')) {
    throw new TypeError(`${label} must be an absolute path`);
  }
  const normalized = resolve(value);
  if (normalized !== value || normalized === parse(normalized).root) {
    throw new TypeError(`${label} must be canonical and cannot be a filesystem root`);
  }
  return normalized;
};

const hashText = (value) => createHash('sha256').update(value, 'utf8').digest('hex');

const claimKey = (identity) => JSON.stringify([
  identity.projectId,
  identity.projectRootIdentity,
  identity.lane,
  identity.executionId,
  identity.slot,
  identity.claimId,
  identity.nonce,
  identity.fenceEpoch,
  identity.runtimeGeneration
]);

const actionKey = (lane, action) => {
  if (typeof action?.actionKey === 'string' && action.actionKey) {
    return `${lane}\0${action.actionKey}`;
  }
  return `${lane}\0${JSON.stringify(action)}`;
};

const requireLanePort = (port) => {
  if (!isRecord(port) || !LANE_SET.has(port.lane)
    || !['listPendingExecutions', 'beginExecution', 'claimNext', 'settleCompleted', 'settleFailed']
      .every((name) => typeof port[name] === 'function')
    || (port.lane === 'generation' && typeof port.renewExecution !== 'function')) {
    throw new TypeError('each ImageGen lane port must implement the production lane contract');
  }
  return port;
};

const requireManager = (manager) => {
  if (!manager || typeof manager.withAccountScopedClientAdmission !== 'function') {
    throw new TypeError('codexAppServerManager must expose account-scoped client admission');
  }
  return manager;
};

const requireScheduler = (scheduler) => {
  const methods = [
    'inspect',
    'enqueue',
    'dispatch',
    'bindTurnIdentity',
    'bindImageIdentity',
    'abortUnboundReservation',
    'settleReservation',
    'switchRuntimeGeneration'
  ];
  if (!scheduler || methods.some((method) => typeof scheduler[method] !== 'function')) {
    throw new ImagegenProductionCoordinatorError(
      'IMAGEGEN_SCHEDULER_CONTRACT_INVALID',
      '账号级 scheduler 缺少生产 ClaimFence 调度或原子 outcome 结算能力'
    );
  }
  return scheduler;
};

const requireManagedWorkspace = (workspace) => {
  if (!workspace || typeof workspace.prepare !== 'function'
    || typeof workspace.prepareClaimStaging !== 'function'
    || typeof workspace.copyInput !== 'function'
    || typeof workspace.workspaceRoot !== 'string') {
    throw new TypeError('managedCodexWorkspace has an invalid contract');
  }
  return workspace;
};

const requirePinAdapter = (adapter) => {
  if (!adapter || adapter.supported !== true || typeof adapter.setPinned !== 'function') {
    const error = new ImagegenProductionCoordinatorError(
      typeof adapter?.code === 'string' ? adapter.code : 'CODEX_THREAD_PINNING_UNSUPPORTED',
      '生产 ImageGen 协调者要求受支持且可证明的线程置顶能力',
      { state: 'environment_blocked', scope: 'global' }
    );
    error.deterministicPreAdmission = true;
    throw error;
  }
  return adapter;
};

const normalizeAccountContext = (value) => {
  if (!isRecord(value)
    || typeof value.accountIdentityHash !== 'string'
    || !ACCOUNT_IDENTITY.test(value.accountIdentityHash)
    || typeof value.runtimeGeneration !== 'string'
    || !RUNTIME_GENERATION.test(value.runtimeGeneration)
    || typeof value.cliVersion !== 'string'
    || typeof value.cliSha256 !== 'string'
    || !SHA256.test(value.cliSha256)) {
    throw new TypeError('account-scoped App Server context is invalid');
  }
  return Object.freeze({
    accountIdentityHash: value.accountIdentityHash,
    runtimeGeneration: value.runtimeGeneration,
    // CLI discovery and the complete capability handshake are owned by the
    // AppServerManager. Keep the exact version/hash bound to this admission;
    // do not hard-code one Desktop build and thereby defeat idle upgrades.
    cliVersion: safeText(value.cliVersion, 'account.cliVersion', 128),
    cliSha256: value.cliSha256,
    ...(typeof value.codexHome === 'string' ? { codexHome: value.codexHome } : {})
  });
};

const normalizeExecution = (value, lane) => {
  if (!isRecord(value)) throw new TypeError('lane execution must be an object');
  const workerCount = value.workerCount;
  if (!Number.isSafeInteger(workerCount) || workerCount < 1 || workerCount > 4) {
    throw new TypeError('lane execution workerCount must be an integer from 1 through 4');
  }
  if (value.lane !== lane) throw new TypeError('lane execution crossed its canonical lane');
  return freezeDeep({
    ...structuredClone(value),
    lane,
    projectId: safeText(value.projectId, 'execution.projectId'),
    projectRoot: canonicalDirectory(value.projectRoot, 'execution.projectRoot'),
    projectRootIdentity: safeText(
      value.projectRootIdentity,
      'execution.projectRootIdentity',
      1024
    ),
    projectStateRoot: canonicalDirectory(value.projectStateRoot, 'execution.projectStateRoot'),
    executionId: safeText(value.executionId, 'execution.executionId'),
    workerCount
  });
};

const normalizeClaimResult = (value, expectedFence) => {
  if (!isRecord(value)) throw new TypeError('lane claim result must be an object');
  if (value.done === true) return freezeDeep(structuredClone(value));
  if (value.done !== false || !isRecord(value.imagegenRequest)) {
    throw new TypeError('lane claim result must be done or contain one ImageGen request');
  }
  const observedFence = normalizeClaimFenceV1(value.claimFence);
  assertClaimFenceV1({ expected: expectedFence, observed: observedFence });
  const prompt = safeText(value.imagegenRequest.prompt, 'imagegenRequest.prompt', 256 * 1024);
  const references = value.imagegenRequest.referenced_image_paths ?? [];
  if (!Array.isArray(references) || references.length > 16
    || references.some((entry) => typeof entry !== 'string' || !isAbsolute(entry))) {
    throw new TypeError('imagegenRequest.referenced_image_paths must be absolute paths');
  }
  return freezeDeep({
    ...structuredClone(value),
    done: false,
    claimFence: observedFence,
    queueItemKey: safeText(value.queueItemKey, 'claim.queueItemKey', 2048),
    imagegenRequest: {
      prompt,
      referenced_image_paths: references.map((entry) => resolve(entry))
    }
  });
};

const referenceInputsFor = (claim) => {
  if (Array.isArray(claim.inputs)) {
    if (claim.inputs.length > 16) throw new TypeError('claim inputs exceed the supported limit');
    return claim.inputs.map((entry, index) => {
      if (!isRecord(entry) || !['source', 'reference'].includes(entry.role)
        || typeof entry.path !== 'string' || !isAbsolute(entry.path)) {
        throw new TypeError(`claim.inputs[${index}] is invalid`);
      }
      return Object.freeze({
        inputId: safeText(entry.inputId ?? `input-${index + 1}`, `claim.inputs[${index}].inputId`),
        role: entry.role,
        path: resolve(entry.path),
        expectedSourceFingerprint: entry.expectedSourceFingerprint ?? null
      });
    });
  }
  return claim.imagegenRequest.referenced_image_paths.map((entry, index) => Object.freeze({
    inputId: `reference-${index + 1}`,
    role: 'reference',
    path: entry,
    expectedSourceFingerprint: null
  }));
};

const extensionFor = (value) => {
  const extension = extname(value).slice(1).toLowerCase();
  if (!/^[a-z0-9]{1,10}$/u.test(extension)) return 'png';
  return extension;
};

const managedTurnInput = ({ execScript, fence, queueItemKey }) => Object.freeze([
  Object.freeze({
    type: 'text',
    text: [
      '这是后台托管的单张 ImageGen 调用。只执行下面的 functions.exec JavaScript；',
      '不要修改脚本、不要调用第二次 ImageGen、不要选择其他图片、不要继续处理下一项。',
      `claim=${fence.claimId}; queueItem=${queueItemKey}`,
      execScript
    ].join('\n')
  })
]);

const safeError = (error) => Object.freeze({
  code: typeof error?.code === 'string' ? error.code : 'IMAGEGEN_COORDINATOR_ERROR',
  message: String(error?.message || error).replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(0, 2_000),
  protectedRecovery: error?.protectedRecovery === true,
  ...(typeof error?.executionId === 'string' ? { executionId: error.executionId } : {}),
  ...(error?.releasePhase === 'finalizing' ? { releasePhase: error.releasePhase } : {})
});

export class ImagegenProductionCoordinatorError extends Error {
  constructor(code, message, details = null, cause = null) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ImagegenProductionCoordinatorError';
    this.code = code;
    this.details = details;
  }
}

const defaultPinAdapterFactory = (client) => Object.freeze({
  supported: client?.threadPinning?.supported === true,
  code: client?.threadPinning?.code ?? 'CODEX_THREAD_PINNING_UNSUPPORTED',
  setPinned: (threadId, pinned) => client.setThreadPinned(threadId, pinned)
});

const defaultGeneratedImagesRoot = ({ accountContext }) => {
  if (typeof accountContext.codexHome !== 'string') {
    throw new ImagegenProductionCoordinatorError(
      'CODEX_HOME_UNAVAILABLE',
      '账号级 App Server admission 未提供 exact CODEX_HOME，不能验证 generated_images'
    );
  }
  return join(canonicalDirectory(accountContext.codexHome, 'CODEX_HOME'), 'generated_images');
};

/**
 * Account-wide production coordinator for all three ImageGen lanes.
 *
 * Lane ports own only project-local candidate claiming and exact settlement.
 * This coordinator is the sole owner of account reservations and runnable App
 * Server turns. In particular, a local claim never becomes executable until a
 * grant from this coordinator is routed to it.
 */
export const createImagegenProductionCoordinator = ({
  applicationStateRoot,
  codexAppServerManager,
  managedCodexWorkspace,
  managedCodexThreadStartCoordinator,
  lanePorts,
  runAppServerAttempt,
  createPinAdapter = defaultPinAdapterFactory,
  resolveGeneratedImagesRoot = defaultGeneratedImagesRoot,
  openScheduler = openImagegenGlobalScheduler,
  createJournal = createImagegenProjectClaimJournal,
  createReceipt = createImagegenInvocationReceiptStore,
  createClaimId = randomUUID,
  createNonce = randomUUID,
  readTrustedTerminalOutcome = readTrustedImagegenTerminalOutcome,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  executionRenewIntervalMs = DEFAULT_EXECUTION_RENEW_INTERVAL_MS,
  setTimer = setInterval,
  clearTimer = clearInterval,
  now = () => new Date()
} = {}) => {
  const stateRoot = canonicalDirectory(applicationStateRoot, 'applicationStateRoot');
  const manager = requireManager(codexAppServerManager);
  const workspace = requireManagedWorkspace(managedCodexWorkspace);
  if (!managedCodexThreadStartCoordinator) {
    throw new TypeError('managedCodexThreadStartCoordinator is required');
  }
  if (!Array.isArray(lanePorts) || lanePorts.length !== LANES.length) {
    throw new TypeError('exactly three ImageGen lane ports are required');
  }
  const ports = new Map(lanePorts.map((candidate) => {
    const port = requireLanePort(candidate);
    return [port.lane, port];
  }));
  if (ports.size !== LANES.length || LANES.some((lane) => !ports.has(lane))) {
    throw new TypeError('ImageGen lane ports must cover each canonical lane exactly once');
  }
  if (typeof runAppServerAttempt !== 'function' || typeof createPinAdapter !== 'function'
    || typeof resolveGeneratedImagesRoot !== 'function' || typeof openScheduler !== 'function'
    || typeof createJournal !== 'function' || typeof createReceipt !== 'function'
    || typeof createClaimId !== 'function' || typeof createNonce !== 'function'
    || typeof readTrustedTerminalOutcome !== 'function'
    || typeof now !== 'function' || typeof setTimer !== 'function' || typeof clearTimer !== 'function') {
    throw new TypeError('ImageGen production coordinator dependencies are invalid');
  }
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 100 || pollIntervalMs > 60_000) {
    throw new TypeError('pollIntervalMs must be between 100 and 60000');
  }
  if (!Number.isSafeInteger(executionRenewIntervalMs)
    || executionRenewIntervalMs < 100
    || executionRenewIntervalMs > DEFAULT_EXECUTION_RENEW_INTERVAL_MS) {
    throw new TypeError('executionRenewIntervalMs must be between 100 and 300000');
  }

  const schedulers = new Map();
  const claims = new Map();
  const executions = new Map();
  const actionFlights = new Map();
  const grantFlights = new Map();
  let timer = null;
  let closed = false;
  let pollFlight = null;
  let lastError = null;
  let lastPollAt = null;
  let orphanedGrant = null;

  const readNow = () => {
    const value = now();
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
      throw new TypeError('now must return a valid Date');
    }
    return value;
  };

  const withExecutionLeaseOperation = async (executionKey, executionState, operation) => {
    const predecessor = executionState.leaseOperation;
    const flight = (async () => {
      await predecessor?.catch(() => {});
      return operation();
    })();
    executionState.leaseOperation = flight;
    try {
      return await flight;
    } finally {
      if (executionState.leaseOperation === flight) executionState.leaseOperation = null;
    }
  };

  const schedulerFor = async (accountContext) => {
    const account = normalizeAccountContext(accountContext);
    let scheduler = schedulers.get(account.accountIdentityHash);
    if (scheduler) {
      const snapshot = await scheduler.inspect();
      if (snapshot.runtimeGeneration !== account.runtimeGeneration) {
        if (snapshot.reservations.length > 0
          || snapshot.queues.some((entry) => entry.pending.length > 0)) {
          throw new ImagegenProductionCoordinatorError(
            'RUNTIME_GENERATION_RECOVERY_REQUIRED',
            '旧 App Server runtime 仍有 ImageGen claim，已阻止新 runtime 静默接管',
            {
              accountIdentityHash: account.accountIdentityHash,
              expected: snapshot.runtimeGeneration,
              observed: account.runtimeGeneration
            }
          );
        }
        await scheduler.switchRuntimeGeneration({
          operationId: `runtime-switch:${snapshot.runtimeGeneration}:${account.runtimeGeneration}`,
          expectedRuntimeGeneration: snapshot.runtimeGeneration,
          nextRuntimeGeneration: account.runtimeGeneration
        });
      }
      return scheduler;
    }
    scheduler = requireScheduler(await openScheduler({
      applicationStateRoot: stateRoot,
      accountIdentityHash: account.accountIdentityHash,
      initialRuntimeGeneration: account.runtimeGeneration
    }));
    schedulers.set(account.accountIdentityHash, scheduler);
    return scheduler;
  };

  const advanceJournalTo = async (record, states, summary) => {
    for (const state of states) {
      await record.authorities.journal.advanceStable(record.fence, state, {
        ...summary,
        state
      });
    }
  };

  const attemptPendingExecutionFinish = async (executionKey) => {
    const executionState = executions.get(executionKey);
    if (!executionState?.pendingFinish) return null;
    if (executionState.finishFlight) return executionState.finishFlight;
    const pending = executionState.pendingFinish;
    const flight = withExecutionLeaseOperation(executionKey, executionState, async () => {
      if (typeof pending.port.finishExecution === 'function') {
        await pending.port.finishExecution({
          execution: executionState.execution,
          slot: pending.slot,
          result: pending.result
        });
      }
      executionState.activeSlots.delete(pending.slot);
      executionState.pendingFinish = null;
      if (executions.get(executionKey) === executionState) executions.delete(executionKey);
      return Object.freeze({ finished: true });
    });
    executionState.finishFlight = flight;
    try {
      return await flight;
    } catch (error) {
      error.protectedRecovery = true;
      error.executionId = executionState.execution.executionId;
      error.releasePhase = 'finalizing';
      throw error;
    } finally {
      if (executions.get(executionKey) === executionState
        && executionState.finishFlight === flight) {
        executionState.finishFlight = null;
      }
    }
  };

  const finishExecutionSlot = async ({ port, execution, executionKey, slot, result }) => {
    const executionState = executions.get(executionKey);
    if (!executionState || !executionState.activeSlots.has(slot)) return null;
    if (executionState.activeSlots.size > 1) {
      executionState.activeSlots.delete(slot);
      return Object.freeze({ finished: false });
    }
    executionState.pendingFinish ??= Object.freeze({ port, slot, result });
    // The final active slot is deliberately retained until the exact project
    // execution lease release succeeds. A transient release failure therefore
    // remains visible and retryable on the next coordinator poll instead of
    // becoming an execution with zero slots that can never make progress.
    return attemptPendingExecutionFinish(executionKey);
  };

  const renewExecutionLeaseIfDue = async (executionKey, executionState, nowMs) => {
    if (typeof executionState.port.renewExecution !== 'function'
      || executionState.nextLeaseRenewalAt === null
      || nowMs < executionState.nextLeaseRenewalAt
      || executionState.pendingFinish !== null) {
      return null;
    }
    try {
      return await withExecutionLeaseOperation(executionKey, executionState, async () => {
        if (executions.get(executionKey) !== executionState
          || executionState.pendingFinish !== null) return null;
        const previous = executionState.execution;
        const renewed = normalizeExecution(
          await executionState.port.renewExecution({ execution: previous }),
          previous.lane
        );
        for (const field of [
          'lane', 'projectId', 'projectRoot', 'projectRootIdentity',
          'projectStateRoot', 'executionId', 'workerCount'
        ]) {
          if (renewed[field] !== previous[field]) {
            throw new ImagegenProductionCoordinatorError(
              'IMAGEGEN_EXECUTION_RENEWAL_IDENTITY_CONFLICT',
              `项目执行租约续租改变了不可变 execution 字段：${field}`
            );
          }
        }
        executionState.execution = renewed;
        executionState.nextLeaseRenewalAt = nowMs + executionRenewIntervalMs;
        for (const record of claims.values()) {
          if (record.executionKey === executionKey) record.execution = renewed;
        }
        return Object.freeze({ renewed: true, executionId: renewed.executionId });
      });
    } catch (error) {
      error.protectedRecovery = true;
      error.executionId = executionState.execution.executionId;
      throw error;
    }
  };

  const stageInputs = async ({ execution, claim, fence }) => {
    const staging = await workspace.prepareClaimStaging({
      projectId: fence.projectId,
      lane: fence.lane,
      executionId: fence.executionId,
      claimId: fence.claimId
    });
    const copied = [];
    for (const input of referenceInputsFor(claim)) {
      copied.push(await workspace.copyInput({
        projectId: fence.projectId,
        lane: fence.lane,
        executionId: fence.executionId,
        claimId: fence.claimId,
        inputId: input.inputId,
        inputRole: input.role,
        fileExtension: extensionFor(input.path),
        sourcePath: input.path,
        expectedSourceFingerprint: input.expectedSourceFingerprint
      }));
    }
    const source = copied.find((entry, index) => referenceInputsFor(claim)[index].role === 'source');
    const referenceFingerprints = copied
      .filter((entry, index) => referenceInputsFor(claim)[index].role === 'reference')
      .map((entry) => entry.receipt.sourceFingerprint);
    const stagedReferencePaths = copied.map((entry) => entry.inputPath);
    const execScript = makeImagegenExecScript({
      prompt: claim.imagegenRequest.prompt,
      referencedImagePaths: stagedReferencePaths
    });
    return Object.freeze({
      staging,
      execScript,
      input: managedTurnInput({ execScript, fence, queueItemKey: claim.queueItemKey }),
      promptSha256: hashText(claim.imagegenRequest.prompt),
      sourceImageFingerprint: source?.receipt.sourceFingerprint ?? null,
      referenceFingerprints: Object.freeze(referenceFingerprints),
      stagedReferencePaths: Object.freeze(stagedReferencePaths),
      execution
    });
  };

  const initializeAuthorities = async ({ execution, claim, fence, staged, generatedImagesRoot }) => {
    await mkdir(execution.projectStateRoot, { recursive: true });
    const journal = createJournal({
      journalFile: join(execution.projectStateRoot, JOURNAL_FILENAME[fence.lane]),
      projectId: fence.projectId,
      projectRootIdentity: execution.projectRootIdentity,
      lane: fence.lane
    });
    const identity = Object.freeze({
      ...fence,
      projectRootIdentity: execution.projectRootIdentity
    });
    const receipt = createReceipt({
      receiptFile: join(staged.staging.stagingPath, 'invocation-receipt.v1.json'),
      generatedImagesRoot
    });
    const initialization = Object.freeze({
      queueItemKey: claim.queueItemKey,
      fence,
      promptSha256: staged.promptSha256,
      sourceImageFingerprint: staged.sourceImageFingerprint,
      referenceFingerprints: staged.referenceFingerprints
    });
    await journal.initializeClaim(initialization);
    await receipt.initializeClaim({
      identity,
      promptSha256: staged.promptSha256,
      sourceImageFingerprint: staged.sourceImageFingerprint,
      referenceFingerprints: staged.referenceFingerprints
    });
    return Object.freeze({ journal, receipt, identity });
  };

  const routeGrants = (grants, scheduler, accountContext) => {
    if (!Array.isArray(grants)) {
      throw new TypeError('scheduler mutation did not return a grants array');
    }
    // Scheduler mutations persist grants before returning them. Once shutdown
    // begins, those exact reservations remain recovery-owned and must not
    // start another App Server attempt in this process.
    if (closed) return;
    for (const grant of grants) {
      const key = claimKey(grant.identity);
      const record = claims.get(key);
      if (!record) {
        orphanedGrant = Object.freeze({
          observedAt: readNow().toISOString(),
          accountIdentityHash: accountContext.accountIdentityHash,
          reservationToken: grant.reservationToken,
          identity: frozenClone(grant.identity)
        });
        lastError = Object.freeze({
          code: 'IMAGEGEN_ORPHANED_GRANT_RECOVERY_REQUIRED',
          message: '持久化 scheduler grant 没有当前进程 claim owner；已保留容量等待恢复',
          protectedRecovery: true
        });
        continue;
      }
      if (grantFlights.has(grant.reservationToken)) continue;
      const flight = launchGrant({ record, grant, scheduler, accountContext })
        .catch((error) => {
          lastError = safeError(error);
        })
        .finally(() => {
          if (grantFlights.get(grant.reservationToken) === flight) {
            grantFlights.delete(grant.reservationToken);
          }
        });
      grantFlights.set(grant.reservationToken, flight);
    }
  };

  const exactSettlement = async ({ scheduler, grant, boundIdentity, outcome }) => {
    if (typeof scheduler.settleReservation !== 'function') {
      throw new ImagegenProductionCoordinatorError(
        'IMAGEGEN_SCHEDULER_SETTLEMENT_UNSUPPORTED',
        '账号级 scheduler 不支持带可信 provider outcome 的原子结算'
      );
    }
    return scheduler.settleReservation({
      reservationToken: grant.reservationToken,
      identity: boundIdentity,
      // The scheduler owns the grant's feedback epoch and validates it
      // against the persisted reservation. Callers classify only a trusted
      // terminal provider outcome; they cannot forge or advance the epoch.
      outcome
    });
  };

  const settleDeterministicPreTurnFailure = async ({ record, grant, scheduler, error, accountContext }) => {
    const aborted = await scheduler.abortUnboundReservation({
      reservationToken: grant.reservationToken,
      admissionIdentity: grant.identity,
      reasonCode: typeof error?.code === 'string' ? error.code : 'IMAGEGEN_PRE_TURN_FAILURE'
    });
    routeGrants(aborted.grants, scheduler, accountContext);
    await record.port.settleFailed({
      execution: record.execution,
      slot: record.fence.slot,
      claimFence: record.fence,
      errorCode: typeof error?.code === 'string' ? error.code : 'PRE_TURN_FAILURE'
    });
    await record.authorities.journal.applyOverlay(record.fence, 'failed_retryable', {
      reasonCode: typeof error?.code === 'string' ? error.code : 'IMAGEGEN_PRE_TURN_FAILURE',
      message: String(error?.message || error).slice(0, 2_000),
      observedAt: readNow().toISOString()
    });
    claims.delete(claimKey(grant.identity));
    await finishExecutionSlot({
      port: record.port,
      execution: record.execution,
      executionKey: record.executionKey,
      slot: record.fence.slot,
      result: Object.freeze({ done: true, failed: true })
    });
  };

  const settleTrustedProviderFailure = async ({
    error,
    record,
    grant,
    scheduler,
    boundIdentity,
    accountContext,
    client,
    pinAdapter
  }) => {
    const trusted = readTrustedTerminalOutcome(error);
    if (trusted === null) return false;
    if (trusted.outcome !== 'provider_rate_limit'
      || boundIdentity.threadId === null || boundIdentity.turnId === null
      || boundIdentity.itemId === null
      || trusted.threadId !== boundIdentity.threadId
      || trusted.turnId !== boundIdentity.turnId
      || trusted.itemId !== boundIdentity.itemId
      || typeof error.finalize !== 'function'
      || typeof error.disposeTurnObservers !== 'function') {
      throw new ImagegenProductionCoordinatorError(
        'IMAGEGEN_TRUSTED_TERMINAL_IDENTITY_CONFLICT',
        '可信 provider 终态与 scheduler exact invocation identity 不一致'
      );
    }
    const observedAt = readNow().toISOString();
    await record.port.settleFailed({
      execution: record.execution,
      slot: record.fence.slot,
      claimFence: record.fence,
      errorCode: 'PROVIDER_RATE_LIMIT'
    });
    await record.authorities.receipt.retire({
      identity: record.authorities.identity,
      reasonCode: 'CODEX_IMAGEGEN_PROVIDER_USAGE_LIMIT',
      message: '官方 App Server 证明本次 ImageGen 因 provider usage limit 未生成图片'
    });
    await record.authorities.journal.retire(record.fence, {
      reasonCode: 'CODEX_IMAGEGEN_PROVIDER_USAGE_LIMIT',
      message: '官方 App Server exact item 终态证明本次未生成图片',
      observedAt
    });
    const released = await exactSettlement({
      scheduler,
      grant,
      boundIdentity,
      outcome: trusted.outcome
    });
    routeGrants(released.grants, scheduler, accountContext);
    const cleanupErrors = [];
    await error.disposeTurnObservers().catch((cleanupError) => {
      cleanupErrors.push(safeError(cleanupError));
    });
    const finalized = await error.finalize({
      terminalName: `未生成｜${record.execution.projectId}｜${record.claim.queueItemKey}`,
      businessCommitted: true,
      capacityReleased: true
    }).catch((cleanupError) => {
      cleanupErrors.push(safeError(cleanupError));
      return Object.freeze({ cleanupComplete: false, cleanupErrors: [] });
    });
    claims.delete(claimKey(grant.identity));
    if (!closed) {
      try {
        await claimSlot({
          port: record.port,
          execution: record.execution,
          executionKey: record.executionKey,
          slot: record.fence.slot,
          client,
          pinAdapter,
          accountContext,
          scheduler
        });
      } catch (claimError) {
        claimError.protectedRecovery = true;
        lastError = safeError(claimError);
      }
    }
    if (!closed) {
      const next = await scheduler.dispatch({
        runtimeGeneration: accountContext.runtimeGeneration
      });
      routeGrants(next.grants, scheduler, accountContext);
    }
    if (cleanupErrors.length > 0 || finalized?.cleanupComplete !== true) {
      lastError = Object.freeze({
        code: 'IMAGEGEN_MANAGED_THREAD_CLEANUP_FAILED',
        message: 'provider 终态已落库且容量已释放，但托管线程未完成安全归档',
        protectedRecovery: true,
        cleanupErrors: Object.freeze([
          ...cleanupErrors,
          ...(Array.isArray(finalized?.cleanupErrors) ? finalized.cleanupErrors : [])
        ])
      });
    }
    return true;
  };

  async function launchGrant({ record, grant, scheduler, accountContext }) {
    return manager.withAccountScopedClientAdmission(async (client, rawCurrentAccount) => {
      if (closed) return;
      const currentAccount = normalizeAccountContext(rawCurrentAccount);
      if (currentAccount.accountIdentityHash !== accountContext.accountIdentityHash
        || currentAccount.runtimeGeneration !== accountContext.runtimeGeneration) {
        const error = new ImagegenProductionCoordinatorError(
          'IMAGEGEN_RUNTIME_CHANGED_AFTER_GRANT',
          'App Server account/runtime 在 reservation 后发生变化，保留 claim 等待恢复'
        );
        error.protectedRecovery = true;
        throw error;
      }
      const pinAdapter = requirePinAdapter(createPinAdapter(client, currentAccount));
      let boundIdentity = grant.identity;
      let attempt = null;
      try {
        attempt = await runAppServerAttempt({
          client,
          pinAdapter,
          managedCwd: workspace.workspaceRoot,
          managedCodexThreadStartCoordinator,
          claimIdentity: record.authorities.identity,
          receiptStore: record.authorities.receipt,
          activeName: `请勿操作｜${record.execution.projectId}｜${record.fence.lane}｜${record.claim.queueItemKey}`,
          input: record.staged.input,
          onTurnBound: async ({ threadId, turnId }) => {
            const outcome = await scheduler.bindTurnIdentity({
              admissionIdentity: grant.identity,
              reservationToken: grant.reservationToken,
              turnIdentity: { threadId, turnId }
            });
            boundIdentity = outcome.reservation.identity;
            await advanceJournalTo(record, ['invocation_registered', 'turn_started'], {
              threadId,
              turnId
            });
          },
          onImageStarted: async ({ threadId, turnId, itemId }) => {
            const outcome = await scheduler.bindImageIdentity({
              turnBoundIdentity: boundIdentity,
              reservationToken: grant.reservationToken,
              itemIdentity: { itemId }
            });
            boundIdentity = outcome.reservation.identity;
            await advanceJournalTo(record, ['image_started'], { threadId, turnId, itemId });
          }
        });
        const receiptSnapshot = attempt.receipt
          ?? await record.authorities.receipt.readSnapshot();
        if (receiptSnapshot.state !== 'image_recorded'
          || receiptSnapshot.savedPath !== attempt.evidence.savedPath
          || !SHA256.test(receiptSnapshot.pngSha256)) {
          throw new ImagegenProductionCoordinatorError(
            'IMAGEGEN_OFFICIAL_RECEIPT_INCOMPLETE',
            '官方 App Server item 与 PNG receipt 尚未形成可结算证据'
          );
        }
        await advanceJournalTo(record, ['image_recorded'], {
          threadId: attempt.threadId,
          turnId: attempt.turnId,
          itemId: attempt.itemId,
          pngSha256: receiptSnapshot.pngSha256,
          savedPath: receiptSnapshot.savedPath
        });
        const settled = await record.port.settleCompleted({
          execution: record.execution,
          slot: record.fence.slot,
          claimFence: record.fence,
          generatedPath: receiptSnapshot.savedPath,
          pngSha256: receiptSnapshot.pngSha256,
          generatedImageRoot: record.generatedImagesRoot,
          sessionRoots: record.sessionRoots
        });
        await advanceJournalTo(record, [
          'staged',
          'evidence_verified',
          'publishing',
          'completed'
        ], {
          settlement: settled ?? null,
          pngSha256: receiptSnapshot.pngSha256,
          officialIdentity: {
            threadId: attempt.threadId,
            turnId: attempt.turnId,
            itemId: attempt.itemId
          }
        });
        const released = await exactSettlement({
          scheduler,
          grant,
          boundIdentity,
          outcome: 'provider_success'
        });
        routeGrants(released.grants, scheduler, currentAccount);
        const finalized = await attempt.finalize({
          terminalName: `已完成｜${record.execution.projectId}｜${record.claim.queueItemKey}`,
          businessCommitted: true,
          capacityReleased: true
        }).catch((error) => Object.freeze({
          cleanupComplete: false,
          cleanupErrors: Object.freeze([safeError(error)])
        }));
        claims.delete(claimKey(grant.identity));
        if (!closed) {
          try {
            await claimSlot({
              port: record.port,
              execution: record.execution,
              executionKey: record.executionKey,
              slot: record.fence.slot,
              client,
              pinAdapter,
              accountContext: currentAccount,
              scheduler
            });
          } catch (error) {
            error.protectedRecovery = true;
            lastError = safeError(error);
          }
        }
        if (!closed) {
          const next = await scheduler.dispatch({
            runtimeGeneration: currentAccount.runtimeGeneration
          });
          routeGrants(next.grants, scheduler, currentAccount);
        }
        if (finalized?.cleanupComplete !== true) {
          lastError = Object.freeze({
            code: 'IMAGEGEN_MANAGED_THREAD_CLEANUP_FAILED',
            message: '业务已提交且容量已释放，但托管线程未完成安全归档',
            protectedRecovery: true,
            cleanupErrors: finalized?.cleanupErrors ?? []
          });
        }
      } catch (error) {
        if (await settleTrustedProviderFailure({
          error,
          record,
          grant,
          scheduler,
          boundIdentity,
          accountContext: currentAccount,
          client,
          pinAdapter
        })) return;
        if (boundIdentity.threadId === null
          && (error?.deterministicPreDispatch === true
            || error?.deterministicPreAdmission === true
            || error?.outcomeUnknown === false)) {
          await settleDeterministicPreTurnFailure({
            record,
            grant,
            scheduler,
            error,
            accountContext: currentAccount
          });
          return;
        }
        error.protectedRecovery = true;
        error.reservationToken = grant.reservationToken;
        error.claimIdentity = record.authorities.identity;
        error.boundIdentity = boundIdentity;
        throw error;
      }
    });
  }

  const claimSlot = async ({
    port,
    execution,
    executionKey,
    slot,
    client,
    pinAdapter,
    accountContext,
    scheduler
  }) => {
    if (closed) {
      throw new ImagegenProductionCoordinatorError(
        'IMAGEGEN_COORDINATOR_CLOSED',
        'ImageGen production coordinator is closed to new claims'
      );
    }
    // Capability proof is deliberately repeated immediately before every
    // local claim. No project state may be mutated when the real runtime lacks
    // mandatory pin support.
    requirePinAdapter(pinAdapter ?? createPinAdapter(client, accountContext));
    const claimId = safeText(createClaimId(), 'claimId');
    const nonce = safeText(createNonce(), 'nonce');
    if (claimId === nonce) {
      throw new ImagegenProductionCoordinatorError(
        'IMAGEGEN_CLAIM_IDENTITY_FACTORY_CONFLICT',
        'claimId 与 nonce 工厂返回了相同身份值'
      );
    }
    const fence = normalizeClaimFenceV1({
      projectId: execution.projectId,
      lane: port.lane,
      executionId: execution.executionId,
      slot,
      claimId,
      nonce,
      fenceEpoch: 0,
      runtimeGeneration: accountContext.runtimeGeneration
    });
    const identity = Object.freeze({
      ...fence,
      projectRootIdentity: execution.projectRootIdentity,
      threadId: null,
      turnId: null,
      itemId: null
    });
    const key = claimKey(identity);
    if (claims.has(key)) {
      throw new ImagegenProductionCoordinatorError(
        'IMAGEGEN_CLAIM_OWNER_CONFLICT',
        '同一完整 claim fence 已由另一个协调记录持有'
      );
    }
    const record = {
      port,
      execution,
      executionKey,
      claim: null,
      fence,
      identity,
      preparationState: 'claiming_local',
      staged: null,
      authorities: null,
      generatedImagesRoot: null,
      sessionRoots: null,
      preparationError: null
    };
    claims.set(key, record);
    let claim;
    try {
      claim = normalizeClaimResult(await port.claimNext({
        execution,
        slot,
        claimFence: fence
      }), fence);
    } catch (error) {
      record.preparationState = 'protected_recovery';
      record.preparationError = safeError(error);
      error.protectedRecovery = true;
      error.claimIdentity = identity;
      throw error;
    }
    if (claim.done === true) {
      claims.delete(key);
      await finishExecutionSlot({ port, execution, executionKey, slot, result: claim });
      return claim;
    }
    record.claim = claim;
    record.preparationState = 'local_claimed';
    try {
      const staged = await stageInputs({ execution, claim, fence });
      const generatedImagesRoot = canonicalDirectory(
        await resolveGeneratedImagesRoot({ client, accountContext, execution, claim }),
        'generatedImagesRoot'
      );
      if (typeof accountContext.codexHome !== 'string') {
        throw new ImagegenProductionCoordinatorError(
          'CODEX_HOME_UNAVAILABLE',
          '不能从同一账号 admission 证明 Codex session 根'
        );
      }
      const codexHome = canonicalDirectory(accountContext.codexHome, 'CODEX_HOME');
      const sessionRoots = Object.freeze([
        join(codexHome, 'sessions'),
        join(codexHome, 'archived_sessions')
      ]);
      const authorities = await initializeAuthorities({
        execution,
        claim,
        fence,
        staged,
        generatedImagesRoot
      });
      Object.assign(record, {
        staged,
        authorities,
        generatedImagesRoot,
        sessionRoots,
        preparationState: 'authority_initialized'
      });
      await scheduler.enqueue(identity);
      record.preparationState = 'scheduler_queued';
    } catch (error) {
      record.preparationState = 'protected_recovery';
      record.preparationError = safeError(error);
      error.protectedRecovery = true;
      error.claimIdentity = identity;
      throw error;
    }
    return Object.freeze({ done: false, queued: true, claimFence: fence });
  };

  const beginAction = async ({ port, action, client, pinAdapter, accountContext, scheduler }) => {
    if (closed) return;
    const key = actionKey(port.lane, action);
    if (executions.has(key)) return;
    const execution = normalizeExecution(await port.beginExecution(action), port.lane);
    const executionState = {
      port,
      execution,
      activeSlots: new Set(Array.from({ length: execution.workerCount }, (_, index) => index + 1)),
      pendingFinish: null,
      finishFlight: null,
      leaseOperation: null,
      nextLeaseRenewalAt: typeof port.renewExecution === 'function'
        ? readNow().getTime() + executionRenewIntervalMs
        : null
    };
    executions.set(key, executionState);
    try {
      for (let slot = 1; slot <= execution.workerCount; slot += 1) {
        await claimSlot({
          port,
          execution,
          executionKey: key,
          slot,
          client,
          pinAdapter,
          accountContext,
          scheduler
        });
      }
    } catch (error) {
      const ownedClaims = [...claims.values()].filter((record) => record.execution === execution);
      const ownedSlots = new Set(ownedClaims.map((record) => record.fence.slot));
      for (const activeSlot of [...executionState.activeSlots]) {
        if (!ownedSlots.has(activeSlot)) executionState.activeSlots.delete(activeSlot);
      }
      if (ownedClaims.length === 0) {
        const releaseSlot = executionState.activeSlots.values().next().value ?? 1;
        executionState.activeSlots.clear();
        executionState.activeSlots.add(releaseSlot);
        try {
          await finishExecutionSlot({
            port,
            execution,
            executionKey: key,
            slot: releaseSlot,
            result: Object.freeze({ done: true, failedBeforeClaim: true })
          });
        } catch (releaseError) {
          error.protectedRecovery = true;
          error.executionReleaseError = safeError(releaseError);
        }
      }
      throw error;
    }
  };

  const pollOnceInternal = async () => manager.withAccountScopedClientAdmission(
    async (client, rawAccountContext) => {
      if (closed) return Object.freeze({ status: 'closed' });
      const accountContext = normalizeAccountContext(rawAccountContext);
      const pinAdapter = requirePinAdapter(createPinAdapter(client, accountContext));
      await workspace.prepare();
      const scheduler = await schedulerFor(accountContext);
      const snapshot = await scheduler.inspect();
      const known = new Set(claims.keys());
      const unknownLive = [
        ...snapshot.reservations.map((entry) => entry.identity),
        ...snapshot.queues.flatMap((queue) => queue.pending.map((entry) => entry.identity))
      ].find((identity) => !known.has(claimKey(identity)));
      if (unknownLive) {
        const error = new ImagegenProductionCoordinatorError(
          'IMAGEGEN_SCHEDULER_RECOVERY_REQUIRED',
          'scheduler 存在重启前的 claim；已阻止新领取并等待统一恢复',
          { identity: unknownLive }
        );
        error.protectedRecovery = true;
        throw error;
      }
      const leaseRenewalNowMs = readNow().getTime();
      for (const [executionKey, executionState] of executions) {
        if (executionState.pendingFinish !== null) {
          await attemptPendingExecutionFinish(executionKey);
        }
        const currentExecutionState = executions.get(executionKey);
        if (currentExecutionState) {
          await renewExecutionLeaseIfDue(
            executionKey,
            currentExecutionState,
            leaseRenewalNowMs
          );
        }
      }
      let actionCount = 0;
      for (const lane of LANES) {
        const port = ports.get(lane);
        const actions = await port.listPendingExecutions();
        if (!Array.isArray(actions) || actions.length > MAX_ACTIONS_PER_POLL) {
          throw new TypeError(`${lane} listPendingExecutions returned an invalid action list`);
        }
        for (const action of actions) {
          actionCount += 1;
          const key = actionKey(lane, action);
          if (actionFlights.has(key) || executions.has(key)) continue;
          const operation = beginAction({
            port,
            action,
            client,
            pinAdapter,
            accountContext,
            scheduler
          }).finally(() => {
            if (actionFlights.get(key) === operation) actionFlights.delete(key);
          });
          actionFlights.set(key, operation);
          await operation;
        }
      }
      if (closed) return Object.freeze({ status: 'closed' });
      const dispatched = await scheduler.dispatch({
        runtimeGeneration: accountContext.runtimeGeneration
      });
      routeGrants(dispatched.grants, scheduler, accountContext);
      lastPollAt = readNow().toISOString();
      lastError = null;
      return Object.freeze({
        status: dispatched.status,
        actions: actionCount,
        grants: dispatched.grants.length,
        accountIdentityHash: accountContext.accountIdentityHash,
        runtimeGeneration: accountContext.runtimeGeneration
      });
    }
  );

  const pollOnce = () => {
    if (closed) return Promise.resolve(Object.freeze({ status: 'closed' }));
    if (pollFlight) return pollFlight;
    pollFlight = pollOnceInternal().catch((error) => {
      lastError = safeError(error);
      return Object.freeze({ status: 'blocked', error: lastError });
    }).finally(() => {
      pollFlight = null;
    });
    return pollFlight;
  };

  const start = async () => {
    if (closed) throw new ImagegenProductionCoordinatorError(
      'IMAGEGEN_COORDINATOR_CLOSED',
      'ImageGen production coordinator is closed'
    );
    if (timer === null) {
      timer = setTimer(() => { void pollOnce(); }, pollIntervalMs);
      timer?.unref?.();
    }
    return pollOnce();
  };

  const shutdown = async () => {
    if (closed) return;
    closed = true;
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    await pollFlight?.catch(() => {});
    // Do not await long-running App Server attempts or synthesize a terminal
    // outcome. Exact reservations, ClaimFence journals, and receipts remain
    // recovery-owned. A flight that already has a trusted terminal outcome may
    // finish only that claim's deterministic commit; the closed gates prevent
    // replacement grants, next claims, or another dispatch from starting.
    await Promise.allSettled([...actionFlights.values()]);
  };

  const inspect = () => Object.freeze({
    version: 1,
    started: timer !== null,
    closed,
    lastPollAt,
    lastError,
    orphanedGrant,
    claims: claims.size,
    executions: executions.size,
    pendingExecutionFinishes: [...executions.values()]
      .filter((executionState) => executionState.pendingFinish !== null).length,
    activeGrants: grantFlights.size,
    accounts: Object.freeze([...schedulers.keys()].sort()),
    lanes: LANES
  });

  const hasActivity = () => claims.size > 0
    || executions.size > 0
    || grantFlights.size > 0
    || actionFlights.size > 0;

  return Object.freeze({
    start,
    pollOnce,
    shutdown,
    inspect,
    hasActivity,
    lanes: LANES
  });
};
