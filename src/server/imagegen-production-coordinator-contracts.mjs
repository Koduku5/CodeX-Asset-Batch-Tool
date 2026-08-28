import { createHash } from 'node:crypto';
import { extname, isAbsolute, join, parse, resolve } from 'node:path';

import {
  assertClaimFenceV1,
  normalizeClaimFenceV1
} from '../../engine/scripts/lib/imagegen-claim-contract.mjs';

export const LANES = Object.freeze([
  'generation',
  'gallery-revision',
  'gallery-derivation'
]);
export const LANE_SET = new Set(LANES);
export const SHA256 = /^[a-f0-9]{64}$/u;
export const RUNTIME_GENERATION = /^[a-f0-9]{32}$/u;
export const ACCOUNT_IDENTITY = /^[a-f0-9]{64}$/u;
export const CONTROL = /[\u0000-\u001f\u007f]/u;
const PROMPT_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
export const MAX_ACTIONS_PER_POLL = 256;
export const DEFAULT_POLL_INTERVAL_MS = 1_000;
export const DEFAULT_EXECUTION_RENEW_INTERVAL_MS = 5 * 60_000;
export const JOURNAL_FILENAME = Object.freeze({
  generation: 'imagegen-claims.generation.v1.json',
  'gallery-revision': 'imagegen-claims.gallery-revision.v1.json',
  'gallery-derivation': 'imagegen-claims.gallery-derivation.v1.json'
});

export const freezeDeep = (value) => {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const entry of Array.isArray(value) ? value : Object.values(value)) freezeDeep(entry);
  return Object.freeze(value);
};

export const frozenClone = (value) => freezeDeep(structuredClone(value));

export const isRecord = (value) => value !== null
  && typeof value === 'object'
  && !Array.isArray(value);

export const safeText = (value, label, maximum = 512) => {
  if (typeof value !== 'string' || value.length < 1 || value.length > maximum
    || value.trim() !== value || CONTROL.test(value)) {
    throw new TypeError(`${label} must be a bounded, trimmed non-control string`);
  }
  return value;
};

export const safePromptText = (value, label, maximum = 256 * 1024) => {
  if (typeof value !== 'string' || value.length < 1 || value.length > maximum
    || value.trim() !== value || PROMPT_CONTROL.test(value)) {
    throw new TypeError(`${label} must be bounded, trimmed, and prompt-safe`);
  }
  return value;
};

export const canonicalDirectory = (value, label) => {
  if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0')) {
    throw new TypeError(`${label} must be an absolute path`);
  }
  const normalized = resolve(value);
  if (normalized !== value || normalized === parse(normalized).root) {
    throw new TypeError(`${label} must be canonical and cannot be a filesystem root`);
  }
  return normalized;
};

export const hashText = (value) => createHash('sha256').update(value, 'utf8').digest('hex');

export const claimKey = (identity) => JSON.stringify([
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

export const actionKey = (lane, action) => {
  if (typeof action?.actionKey === 'string' && action.actionKey) {
    return `${lane}\0${action.actionKey}`;
  }
  return `${lane}\0${JSON.stringify(action)}`;
};

export const requireLanePort = (port) => {
  if (!isRecord(port) || !LANE_SET.has(port.lane)
    || !['listPendingExecutions', 'beginExecution', 'claimNext', 'settleCompleted', 'settleFailed']
      .every((name) => typeof port[name] === 'function')
    || (port.lane === 'generation' && typeof port.renewExecution !== 'function')) {
    throw new TypeError('each ImageGen lane port must implement the production lane contract');
  }
  return port;
};

export const requireManager = (manager) => {
  if (!manager || typeof manager.withAccountScopedClientAdmission !== 'function') {
    throw new TypeError('codexAppServerManager must expose account-scoped client admission');
  }
  return manager;
};

export const requireScheduler = (scheduler) => {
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

export const requireManagedWorkspace = (workspace) => {
  if (!workspace || typeof workspace.prepare !== 'function'
    || typeof workspace.prepareClaimStaging !== 'function'
    || typeof workspace.copyInput !== 'function'
    || typeof workspace.workspaceRoot !== 'string') {
    throw new TypeError('managedCodexWorkspace has an invalid contract');
  }
  return workspace;
};

export const requirePinAdapter = (adapter) => {
  if (!adapter || typeof adapter.supported !== 'boolean'
    || (adapter.supported === true && typeof adapter.setPinned !== 'function')) {
    const error = new ImagegenProductionCoordinatorError(
      'CODEX_THREAD_PIN_ADAPTER_INVALID',
      '生产 ImageGen 协调者的线程置顶适配器合同无效',
      { state: 'environment_blocked', scope: 'global' }
    );
    error.deterministicPreAdmission = true;
    throw error;
  }
  return adapter;
};

export const normalizeAccountContext = (value) => {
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

export const normalizeExecution = (value, lane) => {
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

export const normalizeClaimResult = (value, expectedFence) => {
  if (!isRecord(value)) throw new TypeError('lane claim result must be an object');
  if (value.done === true) return freezeDeep(structuredClone(value));
  if (value.done !== false || !isRecord(value.imagegenRequest)) {
    throw new TypeError('lane claim result must be done or contain one ImageGen request');
  }
  const observedFence = normalizeClaimFenceV1(value.claimFence);
  assertClaimFenceV1({ expected: expectedFence, observed: observedFence });
  const prompt = safePromptText(value.imagegenRequest.prompt, 'imagegenRequest.prompt');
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

export const referenceInputsFor = (claim) => {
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

export const extensionFor = (value) => {
  const extension = extname(value).slice(1).toLowerCase();
  if (!/^[a-z0-9]{1,10}$/u.test(extension)) return 'png';
  return extension;
};

export const managedTurnInput = ({ execScript, fence, queueItemKey }) => Object.freeze([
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

export const safeError = (error) => Object.freeze({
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

export const defaultPinAdapterFactory = (client) => Object.freeze({
  supported: client?.threadPinning?.supported === true,
  code: client?.threadPinning?.code ?? 'CODEX_THREAD_PINNING_UNSUPPORTED',
  setPinned: (threadId, pinned) => client.setThreadPinned(threadId, pinned)
});

export const defaultGeneratedImagesRoot = ({ accountContext }) => {
  if (typeof accountContext.codexHome !== 'string') {
    throw new ImagegenProductionCoordinatorError(
      'CODEX_HOME_UNAVAILABLE',
      '账号级 App Server admission 未提供 exact CODEX_HOME，不能验证 generated_images'
    );
  }
  return join(canonicalDirectory(accountContext.codexHome, 'CODEX_HOME'), 'generated_images');
};
