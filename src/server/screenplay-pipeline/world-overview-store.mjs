import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { publishJsonExclusive } from '../../../engine/scripts/lib/pipeline-runtime/lock-protocol.mjs';
import { syncDirectoryBestEffort } from '../../../engine/scripts/lib/pipeline-runtime/runtime-core.mjs';
import { writeJsonFileAtomic } from '../storage/atomic-json-file.mjs';
import { fail, screenplayPipelinePaths } from './contracts.mjs';
import { jsonSha256 } from './episode-candidate-schema.mjs';
import { exactKeys, sameJson } from './first-merge-contracts.mjs';
import {
  SHA256_PATTERN,
  UUID_PATTERN,
  findOperationRevision,
  readBoundedImmutableJson
} from './immutable-json-store-support.mjs';
import { withWorldOverviewPublication } from './merge-lock-execution.mjs';
import {
  worldCapacityEnvelopeIsValid,
  worldIdentifierIsValid
} from './world-overview-contracts.mjs';
import {
  createWorldTerminal,
  validateWorldTerminal
} from './world-overview-terminal-contracts.mjs';

const REFERENCE_KEYS = ['worldHash', 'worldId'];
const SEAL_REFERENCE_KEYS = ['sealHash', 'sealId'];
const CAPACITY_KEYS = [
  'contextWindowTokens', 'inputTokensUpperBound', 'outputReservationTokens'
];
const MAX_WORLD_PROMPT_BYTES = 256 * 1024;
const INVOCATION_KEYS = ['threadId', 'threadMode', 'turnId'];
const REVISION_KEYS = [
  'capabilityFingerprint', 'capacity', 'content', 'genre', 'invocation', 'kind', 'model',
  'operationId', 'sourceFingerprint', 'sourceSeal', 'worldHash', 'worldId'
];
const TRANSACTION_KEYS = [
  'attempt', 'capabilityFingerprint', 'capacity', 'inputFingerprint', 'invocation', 'kind',
  'model', 'operationId', 'phase', 'priorInvocations', 'prompt', 'sourceFingerprint',
  'sourceSeal', 'templateRevision', 'threadMode', 'version'
];

const revisionPayload = (value) => ({
  kind: value.kind,
  worldId: value.worldId,
  operationId: value.operationId,
  sourceFingerprint: value.sourceFingerprint,
  sourceSeal: value.sourceSeal,
  model: value.model,
  capabilityFingerprint: value.capabilityFingerprint,
  capacity: value.capacity,
  invocation: value.invocation,
  genre: value.genre,
  content: value.content
});

const validateReference = (value) => {
  if (!exactKeys(value, REFERENCE_KEYS)
    || !UUID_PATTERN.test(value.worldId ?? '') || !SHA256_PATTERN.test(value.worldHash ?? '')) {
    fail('WORLD_OVERVIEW_STATE_INVALID', '世界观 CURRENT 引用无效');
  }
  return structuredClone(value);
};

const validateRevision = (value, expectedReference = null) => {
  if (!exactKeys(value, REVISION_KEYS)
    || value.kind !== 'screenplay-world-overview'
    || !UUID_PATTERN.test(value.worldId ?? '') || !SHA256_PATTERN.test(value.worldHash ?? '')
    || !worldIdentifierIsValid(value.operationId)
    || !SHA256_PATTERN.test(value.sourceFingerprint ?? '')
    || !exactKeys(value.sourceSeal, SEAL_REFERENCE_KEYS)
    || !UUID_PATTERN.test(value.sourceSeal.sealId ?? '')
    || !SHA256_PATTERN.test(value.sourceSeal.sealHash ?? '')
    || typeof value.model !== 'string' || !value.model
    || !SHA256_PATTERN.test(value.capabilityFingerprint ?? '')
    || !exactKeys(value.capacity, CAPACITY_KEYS)
    || !worldCapacityEnvelopeIsValid(value.capacity)
    || !exactKeys(value.invocation, INVOCATION_KEYS)
    || !worldIdentifierIsValid(value.invocation.threadId)
    || !worldIdentifierIsValid(value.invocation.turnId)
    || typeof value.genre !== 'string' || !value.genre
    || typeof value.content !== 'string' || !value.content
    || value.worldHash !== jsonSha256(revisionPayload(value))) {
    fail('WORLD_OVERVIEW_STATE_INVALID', '世界观 revision 信封无效');
  }
  const reference = { worldId: value.worldId, worldHash: value.worldHash };
  if (expectedReference !== null && !sameJson(reference, expectedReference)) {
    fail('WORLD_OVERVIEW_STATE_INVALID', '世界观 revision 与 CURRENT 引用不一致');
  }
  return structuredClone(value);
};

const validateTransaction = (value) => {
  const invocationValid = value?.invocation === null || (exactKeys(value.invocation, INVOCATION_KEYS)
    && worldIdentifierIsValid(value.invocation.threadId)
    && worldIdentifierIsValid(value.invocation.turnId)
    && value.invocation.threadMode === 'new_thread');
  const priorInvocationsValid = Array.isArray(value?.priorInvocations)
    && value.priorInvocations.length === value.attempt - 1
    && value.priorInvocations.every((invocation) => exactKeys(invocation, INVOCATION_KEYS)
      && worldIdentifierIsValid(invocation.threadId)
      && worldIdentifierIsValid(invocation.turnId)
      && invocation.threadMode === 'new_thread')
    && new Set(value.priorInvocations.map(({ threadId }) => threadId)).size
      === value.priorInvocations.length;
  if (!exactKeys(value, TRANSACTION_KEYS)
    || value.version !== 1 || value.kind !== 'screenplay-world-overview-dispatch'
    || !['dispatching', 'running'].includes(value.phase)
    || !Number.isInteger(value.attempt) || value.attempt < 1 || value.attempt > 3
    || value.threadMode !== 'new_thread'
    || !worldIdentifierIsValid(value.operationId)
    || !SHA256_PATTERN.test(value.sourceFingerprint ?? '')
    || !exactKeys(value.sourceSeal, SEAL_REFERENCE_KEYS)
    || !UUID_PATTERN.test(value.sourceSeal.sealId ?? '')
    || !SHA256_PATTERN.test(value.sourceSeal.sealHash ?? '')
    || typeof value.templateRevision !== 'string' || !value.templateRevision
    || typeof value.model !== 'string' || !value.model
    || !SHA256_PATTERN.test(value.capabilityFingerprint ?? '')
    || !exactKeys(value.capacity, CAPACITY_KEYS)
    || !worldCapacityEnvelopeIsValid(value.capacity)
    || !SHA256_PATTERN.test(value.inputFingerprint ?? '')
    || typeof value.prompt !== 'string' || !value.prompt.trim()
    || Buffer.byteLength(value.prompt, 'utf8') > MAX_WORLD_PROMPT_BYTES
    || !priorInvocationsValid
    || !invocationValid
    || (value.invocation !== null
      && value.priorInvocations.some(({ threadId }) => threadId === value.invocation.threadId))
    || (value.phase === 'dispatching' && value.invocation !== null)
    || (value.phase === 'running' && value.invocation === null)) {
    fail('WORLD_OVERVIEW_STATE_INVALID', '世界观 dispatch transaction 无效');
  }
  return structuredClone(value);
};

const createDispatchTransaction = (request, priorInvocations) => validateTransaction({
  version: 1,
  kind: 'screenplay-world-overview-dispatch',
  phase: 'dispatching',
  attempt: request.attempt,
  threadMode: request.threadMode,
  operationId: request.operationId,
  sourceFingerprint: request.sourceFingerprint,
  sourceSeal: request.sourceSeal,
  templateRevision: request.templateRevision,
  model: request.model,
  capabilityFingerprint: request.capabilityFingerprint,
  capacity: request.capacity,
  inputFingerprint: request.inputFingerprint,
  priorInvocations,
  prompt: request.prompt,
  invocation: null
});

const readBoundedJson = (target) => readBoundedImmutableJson(target, {
  errorCode: 'WORLD_OVERVIEW_STATE_INVALID',
  label: '世界观持久文件'
});

const requestMatches = (revision, request) => revision.operationId === request.operationId
  && revision.sourceFingerprint === request.sourceFingerprint
  && sameJson(revision.sourceSeal, request.sourceSeal)
  && revision.model === request.model
  && revision.capabilityFingerprint === request.capabilityFingerprint
  && sameJson(revision.capacity, request.capacity)
  && sameJson(revision.invocation, request.invocation)
  && revision.genre === request.genre && revision.content === request.content;

const transactionMatches = (transaction, request) => transaction.operationId === request.operationId
  && transaction.attempt === request.attempt
  && transaction.threadMode === request.threadMode
  && transaction.sourceFingerprint === request.sourceFingerprint
  && sameJson(transaction.sourceSeal, request.sourceSeal)
  && transaction.templateRevision === request.templateRevision
  && transaction.model === request.model
  && transaction.capabilityFingerprint === request.capabilityFingerprint
  && sameJson(transaction.capacity, request.capacity)
  && transaction.inputFingerprint === request.inputFingerprint
  && transaction.prompt === request.prompt
  && sameJson(transaction.priorInvocations, request.priorInvocations ?? []);

const sameOperationBinding = (transaction, request) => (
  transaction.operationId === request.operationId
  && transaction.sourceFingerprint === request.sourceFingerprint
  && sameJson(transaction.sourceSeal, request.sourceSeal)
  && transaction.model === request.model
);

export class WorldOverviewStore {
  constructor(projectRoot, { maybeFault = async () => {} } = {}) {
    if (typeof maybeFault !== 'function') throw new TypeError('world maybeFault must be a function');
    const paths = screenplayPipelinePaths(projectRoot);
    this.revisionsRoot = paths.worldOverviewRevisions;
    this.currentPath = paths.worldOverviewCurrent;
    this.overviewPath = paths.worldOverview;
    this.lockPath = paths.worldOverviewLock;
    this.transactionPath = paths.worldOverviewTransaction;
    this.terminalsRoot = paths.worldOverviewTerminals;
    this.maybeFault = maybeFault;
  }

  async #ensureStorage() {
    await Promise.all([
      mkdir(this.revisionsRoot, { recursive: true }),
      mkdir(this.terminalsRoot, { recursive: true })
    ]);
  }
  #revisionPath(worldId) { return join(this.revisionsRoot, `${worldId}.json`); }
  #terminalPath(operationId) {
    const operationHash = createHash('sha256').update(operationId, 'utf8').digest('hex');
    return join(this.terminalsRoot, `${operationHash}.json`);
  }

  async #readReference() {
    try { return validateReference(await readBoundedJson(this.currentPath)); } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }

  async #readRevision(worldId, reference = null) {
    try { return validateRevision(await readBoundedJson(this.#revisionPath(worldId)), reference); } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }

  async #readTransaction() {
    try { return validateTransaction(await readBoundedJson(this.transactionPath)); } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }

  async #readTerminal(operationId) {
    try {
      const terminal = validateWorldTerminal(await readBoundedJson(this.#terminalPath(operationId)));
      if (terminal.operationId !== operationId) {
        fail('WORLD_OVERVIEW_STATE_INVALID', '世界观可信终态 receipt operation 冲突');
      }
      return terminal;
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }

  async #retireCoveredTransaction() {
    const transaction = await this.#readTransaction();
    if (transaction === null) return;
    const terminal = await this.#readTerminal(transaction.operationId);
    if (terminal === null) return;
    if (!sameOperationBinding(transaction, terminal)
      || terminal.attempt !== transaction.attempt
      || !sameJson(terminal.invocation, transaction.invocation)) {
      fail('WORLD_OVERVIEW_STATE_INVALID', '世界观可信终态与活动 transaction 冲突');
    }
    await rm(this.transactionPath, { force: true });
    await syncDirectoryBestEffort(dirname(this.transactionPath));
  }

  async #clearMatchingTransaction(operationId) {
    const transaction = await this.#readTransaction();
    if (transaction === null) return;
    if (transaction.operationId !== operationId) {
      fail('WORLD_OVERVIEW_STATE_INVALID', '世界观 CURRENT 与活动 transaction operation 冲突');
    }
    await rm(this.transactionPath, { force: true });
    await syncDirectoryBestEffort(dirname(this.transactionPath));
  }

  async #publishOverviewProjection(revision) {
    await writeJsonFileAtomic(this.overviewPath, {
      genre: revision.genre,
      content: revision.content
    });
    await syncDirectoryBestEffort(dirname(this.overviewPath));
  }

  async readCurrent() {
    await this.#ensureStorage();
    return withWorldOverviewPublication(this.lockPath, async () => {
      const reference = await this.#readReference();
      if (reference === null) return null;
      const revision = await this.#readRevision(reference.worldId, reference);
      if (revision === null) fail('WORLD_OVERVIEW_STATE_INVALID', '世界观 CURRENT revision 缺失');
      await this.#publishOverviewProjection(revision);
      return revision;
    });
  }

  async readForOperation({ operationId, sourceFingerprint, sourceSeal, model }) {
    await this.#ensureStorage();
    return withWorldOverviewPublication(this.lockPath, async () => {
      const reference = await this.#readReference();
      if (reference !== null) {
        const revision = await this.#readRevision(reference.worldId, reference);
        if (revision === null) fail('WORLD_OVERVIEW_STATE_INVALID', '世界观 CURRENT revision 缺失');
        await this.#publishOverviewProjection(revision);
        await this.#clearMatchingTransaction(revision.operationId);
        return revision;
      }
      const orphan = await findOperationRevision({
        revisionsRoot: this.revisionsRoot,
        operationId,
        readRevision: (worldId) => this.#readRevision(worldId),
        identityOf: ({ worldId }) => worldId,
        conflictCode: 'WORLD_OVERVIEW_OPERATION_CONFLICT',
        conflictMessage: '世界观 operationId 对应多个不可变 revision'
      });
      if (orphan === null) {
        const revisions = await readdir(this.revisionsRoot, { withFileTypes: true });
        if (revisions.some((entry) => entry.isFile() && /^[0-9a-f-]{36}\.json$/u.test(entry.name))) {
          fail('WORLD_OVERVIEW_RECOVERY_REQUIRED', '存在其他 operation 的未提交世界观 revision');
        }
        return null;
      }
      if (orphan.sourceFingerprint !== sourceFingerprint
        || !sameJson(orphan.sourceSeal, sourceSeal) || orphan.model !== model) {
        fail('WORLD_OVERVIEW_OPERATION_CONFLICT', '世界观 operationId 已绑定其他来源或目标模型');
      }
      const recoveredReference = { worldId: orphan.worldId, worldHash: orphan.worldHash };
      await writeJsonFileAtomic(this.currentPath, recoveredReference);
      await syncDirectoryBestEffort(dirname(this.currentPath));
      await this.maybeFault('after_world_current_switched');
      await this.#publishOverviewProjection(orphan);
      await this.maybeFault('after_world_overview_projected');
      await this.#clearMatchingTransaction(orphan.operationId);
      return orphan;
    });
  }

  async readPending({ operationId, sourceFingerprint, sourceSeal, model }) {
    await this.#ensureStorage();
    return withWorldOverviewPublication(this.lockPath, async () => {
      const transaction = await this.#readTransaction();
      if (transaction === null) return null;
      if (!sameOperationBinding(transaction, {
        operationId, sourceFingerprint, sourceSeal, model
      })) {
        fail('WORLD_OVERVIEW_OPERATION_CONFLICT', '活动世界观 transaction 已绑定其他调用');
      }
      return transaction;
    });
  }

  async readTerminalForOperation({ operationId, sourceFingerprint, sourceSeal, model }) {
    await this.#ensureStorage();
    return withWorldOverviewPublication(this.lockPath, async () => {
      await this.#retireCoveredTransaction();
      const terminal = await this.#readTerminal(operationId);
      if (terminal === null) return null;
      if (!sameOperationBinding(terminal, { operationId, sourceFingerprint, sourceSeal, model })) {
        fail('WORLD_OVERVIEW_OPERATION_CONFLICT', '世界观可信终态已绑定其他调用');
      }
      return terminal;
    });
  }

  async beginDispatch(request) {
    await this.#ensureStorage();
    return withWorldOverviewPublication(this.lockPath, async () => {
      const existing = await this.#readTransaction();
      if (existing !== null) {
        if (!transactionMatches(existing, request)) {
          fail('WORLD_OVERVIEW_OPERATION_CONFLICT', '世界观 operationId 已绑定其他 invocation');
        }
        if (existing.phase === 'running') return existing;
        fail('WORLD_OVERVIEW_INVOCATION_OUTCOME_UNKNOWN',
          '世界观 turn 已进入 dispatching 但缺少 exact identity，禁止猜测重试');
      }
      const transaction = createDispatchTransaction(request, []);
      await writeJsonFileAtomic(this.transactionPath, transaction);
      await syncDirectoryBestEffort(dirname(this.transactionPath));
      await this.maybeFault('after_world_dispatch_persisted');
      return transaction;
    });
  }

  async replaceUnstartedDispatch(previous, request) {
    await this.#ensureStorage();
    return withWorldOverviewPublication(this.lockPath, async () => {
      const transaction = await this.#readTransaction();
      if (transaction === null || transaction.phase !== 'dispatching'
        || !transactionMatches(transaction, previous)
        || request.attempt !== transaction.attempt
        || request.threadMode !== transaction.threadMode
        || !sameOperationBinding(transaction, request)) {
        fail('WORLD_OVERVIEW_OPERATION_CONFLICT', '未启动世界观 dispatch 已被其他调用替换');
      }
      const replacement = createDispatchTransaction(request, transaction.priorInvocations);
      await writeJsonFileAtomic(this.transactionPath, replacement);
      await syncDirectoryBestEffort(dirname(this.transactionPath));
      return replacement;
    });
  }

  async beginRetry(previous, request) {
    await this.#ensureStorage();
    return withWorldOverviewPublication(this.lockPath, async () => {
      const transaction = await this.#readTransaction();
      if (transaction === null || transaction.phase !== 'running'
        || !transactionMatches(transaction, previous)
        || !sameJson(transaction.invocation, previous.invocation)
        || request.attempt !== transaction.attempt + 1
        || request.threadMode !== 'new_thread'
        || !sameOperationBinding(transaction, request)) {
        fail('WORLD_OVERVIEW_OPERATION_CONFLICT', '世界观重试不属于已知失败的 exact turn');
      }
      const retry = createDispatchTransaction(request, [
        ...transaction.priorInvocations, transaction.invocation
      ]);
      await writeJsonFileAtomic(this.transactionPath, retry);
      await syncDirectoryBestEffort(dirname(this.transactionPath));
      return retry;
    });
  }

  async recordInvocation(request, invocation) {
    await this.#ensureStorage();
    return withWorldOverviewPublication(this.lockPath, async () => {
      const transaction = await this.#readTransaction();
      if (transaction === null || !transactionMatches(transaction, request)) {
        if (await this.#readTerminal(request.operationId) !== null) {
          fail('WORLD_OVERVIEW_OPERATION_RETIRED', '世界观 operation 已进入可信终态，拒绝迟到回调');
        }
        fail('WORLD_OVERVIEW_OPERATION_CONFLICT', '世界观 invocation 不属于活动 transaction');
      }
      if (transaction.phase === 'running') {
        if (!sameJson(transaction.invocation, invocation)) {
          fail('WORLD_OVERVIEW_INVOCATION_IDENTITY_CONFLICT', '世界观 identity 不能重新绑定');
        }
        return transaction;
      }
      if (transaction.priorInvocations.some(({ threadId }) => threadId === invocation.threadId)) {
        fail('WORLD_OVERVIEW_THREAD_REUSED', '世界观 retry 必须创建新 thread');
      }
      const running = validateTransaction({ ...transaction, phase: 'running', invocation });
      await writeJsonFileAtomic(this.transactionPath, running);
      await syncDirectoryBestEffort(dirname(this.transactionPath));
      await this.maybeFault('after_world_invocation_identity_persisted');
      return running;
    });
  }

  async retireTerminal(request) {
    await this.#ensureStorage();
    return withWorldOverviewPublication(this.lockPath, async () => {
      const transaction = await this.#readTransaction();
      if (transaction === null || transaction.phase !== 'running'
        || !transactionMatches(transaction, request)
        || !sameJson(transaction.invocation, request.invocation)) {
        fail('WORLD_OVERVIEW_OPERATION_CONFLICT', '世界观可信终态不属于活动 exact invocation');
      }
      const terminal = createWorldTerminal(request);
      const existing = await this.#readTerminal(request.operationId);
      if (existing === null) {
        await publishJsonExclusive(this.#terminalPath(request.operationId), terminal);
        await syncDirectoryBestEffort(this.terminalsRoot);
      } else if (!sameJson(existing, terminal)) {
        fail('WORLD_OVERVIEW_OPERATION_CONFLICT', '世界观 operation 已绑定其他可信终态');
      }
      await this.maybeFault('after_world_terminal_persisted');
      await rm(this.transactionPath, { force: true });
      await syncDirectoryBestEffort(dirname(this.transactionPath));
      await this.maybeFault('after_world_transaction_retired');
      return terminal;
    });
  }

  async publish(request) {
    await this.#ensureStorage();
    return withWorldOverviewPublication(this.lockPath, async () => {
      const currentReference = await this.#readReference();
      if (currentReference !== null) {
        const current = await this.#readRevision(currentReference.worldId, currentReference);
        if (current === null) fail('WORLD_OVERVIEW_STATE_INVALID', '世界观 CURRENT revision 缺失');
        if (current.operationId !== request.operationId) {
          fail('WORLD_OVERVIEW_ALREADY_COMMITTED', '世界观已经由其他 operation 提交');
        }
        if (!requestMatches(current, request)) {
          fail('WORLD_OVERVIEW_OPERATION_CONFLICT', '世界观 operationId 已绑定其他调用或结果');
        }
        return current;
      }
      const transaction = await this.#readTransaction();
      if (transaction === null || transaction.phase !== 'running'
        || !transactionMatches(transaction, request)
        || !sameJson(transaction.invocation, request.invocation)) {
        fail('WORLD_OVERVIEW_OPERATION_CONFLICT', '世界观结果不属于已持久化 exact invocation');
      }
      const payload = {
        kind: 'screenplay-world-overview',
        worldId: randomUUID(),
        operationId: request.operationId,
        sourceFingerprint: request.sourceFingerprint,
        sourceSeal: request.sourceSeal,
        model: request.model,
        capabilityFingerprint: request.capabilityFingerprint,
        capacity: request.capacity,
        invocation: request.invocation,
        genre: request.genre,
        content: request.content
      };
      const revision = { ...payload, worldHash: jsonSha256(payload) };
      validateRevision(revision);
      await publishJsonExclusive(this.#revisionPath(revision.worldId), revision);
      await syncDirectoryBestEffort(this.revisionsRoot);
      await this.maybeFault('after_world_revision_installed');
      const reference = { worldId: revision.worldId, worldHash: revision.worldHash };
      await writeJsonFileAtomic(this.currentPath, reference);
      await syncDirectoryBestEffort(dirname(this.currentPath));
      await this.maybeFault('after_world_current_switched');
      await this.#publishOverviewProjection(revision);
      await this.maybeFault('after_world_overview_projected');
      await rm(this.transactionPath, { force: true });
      await syncDirectoryBestEffort(dirname(this.transactionPath));
      return revision;
    });
  }
}
